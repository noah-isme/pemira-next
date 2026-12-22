/**
 * src/server/locks.ts: the named lock helpers on the seeded target schema. The order refusals run on every
 * engine; contention (who waits for whom) only on Docker, because PGlite has one backend and row locks never
 * contend there.
 */
process.env.DB_POOL_MAX = "4";
import { beforeAll, describe, expect, test } from "vitest";
import { connect, testDb } from "../support/db";
import { loadTargetSeed } from "../support/seed";

const { withTx, query } = await import("@/server/db");
const locks = await import("@/server/locks");
const { LockOrderError } = await import("@/server/lock-ledger");
const engine = testDb().engine;

beforeAll(async () => {
  await loadTargetSeed();
});

describe("helpers and the order they enforce", () => {
  test("a cast-shaped transaction: election KEY SHARE, voter_status FOR UPDATE, open check-ins", async () => {
    const r = await withTx(async (tx) => {
      const e = await locks.lockElectionKeyShare(tx, 1);
      const vs = await locks.lockVoterStatus(tx, 1, [2, 1]);
      const ci = await locks.lockOpenCheckins(tx, 1, 1);
      return { e, vs, ci, taken: tx.locks.taken.map((t) => t.level) };
    });
    expect(r.e).toMatchObject({ id: 1, status: "VOTING_OPEN", online_enabled: true, sealed_at: null });
    expect(r.vs.map((v) => v.voter_id)).toEqual([1, 2]); // ascending voter_status.id
    expect(r.vs[0]).toMatchObject({ is_eligible: true, has_voted: false, voting_method: null });
    expect(r.ci).toEqual([]);
    expect(r.taken).toEqual(["election", "voter_status", "checkins"]);
  });

  test("a roll operation: advisory lock first, then the election, voters, voter_status, account, sessions", async () => {
    await withTx(async (tx) => {
      await locks.lockRoll(tx, 1);
      await locks.lockElectionKeyShare(tx, 1);
      expect(await locks.lockVoters(tx, [4])).toEqual([4]);
      await locks.lockVoterStatus(tx, 1, [4]);
      expect(await locks.lockAccounts(tx, [6])).toEqual([6]);
      expect(await locks.lockSessionsOfAccounts(tx, [6], { unrevokedOnly: true })).toEqual([]);
    });
  });

  test("refusals: advisory lock after the election row, an upgrade, a lower level later; the transaction rolls back", async () => {
    await expect(
      withTx(async (tx) => {
        await locks.lockElectionForUpdate(tx, 1);
        await locks.lockRoll(tx, 1);
      }),
    ).rejects.toBeInstanceOf(LockOrderError);
    await expect(
      withTx(async (tx) => {
        await locks.lockElectionKeyShare(tx, 1);
        await locks.lockElectionForUpdate(tx, 1);
      }),
    ).rejects.toThrow(/upgrade/);
    await expect(
      withTx(async (tx) => {
        await locks.lockAccounts(tx, [1]);
        await locks.lockVoterStatus(tx, 1, [1]);
      }),
    ).rejects.toBeInstanceOf(LockOrderError);
    await expect(
      withTx(async (tx) => {
        await locks.lockVoterStatus(tx, 1, [5]);
        await locks.lockVoterStatus(tx, 1, [2]);
      }),
    ).rejects.toThrow(/ascending id/);
  });

  test("a missing election locks nothing and returns null", async () => {
    expect(await withTx((tx) => locks.lockElectionKeyShare(tx, 999))).toBeNull();
    expect(await withTx((tx) => locks.lockElectionForUpdateNoWait(tx, 999))).toEqual({ kind: "missing" });
  });
});

/** Run `sql` on a separate connection with a short lock_timeout; true if it had to wait (timed out). */
async function blocks(sql: string, params: unknown[] = []): Promise<boolean> {
  const c = await connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL lock_timeout = '300ms'");
    try {
      await c.query(sql, params);
      return false;
    } catch (e) {
      if ((e as { code?: string }).code === "55P03") return true;
      throw e;
    } finally {
      await c.query("ROLLBACK");
    }
  } finally {
    await c.end();
  }
}

describe.skipIf(engine === "pglite")("Docker only: contention follows the lock table", () => {
  test("FOR KEY SHARE (a cast) does not block the lazy status UPDATE but blocks the close's FOR UPDATE", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let ready!: () => void;
    const held = new Promise<void>((r) => (ready = r));
    const cast = withTx(async (tx) => {
      await locks.lockElectionKeyShare(tx, 1);
      ready();
      await hold;
    });
    await held;
    try {
      expect(await blocks("UPDATE elections SET current_phase = current_phase WHERE id = 1")).toBe(false);
      expect(await blocks("SELECT id FROM elections WHERE id = 1 FOR UPDATE")).toBe(true);
      // the results-read seal answers "busy" at once instead of waiting
      expect(await withTx((tx) => locks.lockElectionForUpdateNoWait(tx, 1))).toEqual({ kind: "busy" });
    } finally {
      release();
      await cast;
    }
    expect((await withTx((tx) => locks.lockElectionForUpdateNoWait(tx, 1))).kind).toBe("locked");
  });

  test("the roll advisory lock serialises two roll operations on one election, not on two", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let ready!: () => void;
    const held = new Promise<void>((r) => (ready = r));
    const first = withTx(async (tx) => {
      await locks.lockRoll(tx, 1);
      ready();
      await hold;
    });
    await held;
    try {
      const ns = locks.ROLL_ADVISORY_LOCK_NAMESPACE;
      expect(await blocks("SELECT pg_advisory_xact_lock($1::int4, 1)", [ns])).toBe(true);
      expect(await blocks("SELECT pg_advisory_xact_lock($1::int4, 6)", [ns])).toBe(false);
    } finally {
      release();
      await first;
    }
    expect((await query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())")).rows[0].n).toBe(0);
  });
});

describe("a deferred pairing key refused at COMMIT (momus, step 10 round 2)", () => {
  test("withTx raises CommitConstraintError (23503, the constraint named), writes nothing, and the API answers 409", async () => {
    const { CommitConstraintError, getPool } = await import("@/server/db");
    const http = await import("@/server/http");
    // Removing a roll row while its voter_status row stays passes the DELETE and fails only at COMMIT.
    const run = () =>
      withTx(async (tx) => {
        await tx.query("DELETE FROM election_voters WHERE election_id = 1 AND voter_id = 5");
      });
    const err = await run().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CommitConstraintError);
    expect(err).toMatchObject({ code: "23503", constraint: "voter_status_election_voter_fkey" });
    expect((await query("SELECT count(*)::int AS n FROM election_voters WHERE election_id = 1 AND voter_id = 5")).rows[0].n).toBe(1);
    expect(getPool().totalCount - getPool().idleCount).toBe(0);
    const orig = console.error;
    console.error = () => {};
    try {
      const res = await http.route(async () => http.ok(await run()))(new Request("http://localhost/api/v1/probe", { method: "DELETE", headers: { origin: "http://127.0.0.1:3000" } }));
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        code: "CONSTRAINT_CONFLICT",
        message: "Perubahan ditolak karena masih dirujuk oleh data lain.",
        details: { constraint: "voter_status_election_voter_fkey" },
      });
    } finally {
      console.error = orig;
    }
    // Deleting the status row first in the same transaction is the correct order and commits.
    await withTx(async (tx) => {
      await tx.query("DELETE FROM voter_status WHERE election_id = 1 AND voter_id = 5");
      await tx.query("DELETE FROM election_voters WHERE election_id = 1 AND voter_id = 5");
    });
    expect((await query("SELECT count(*)::int AS n FROM election_voters WHERE election_id = 1 AND voter_id = 5")).rows[0].n).toBe(0);
  });
});
