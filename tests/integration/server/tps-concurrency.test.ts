/**
 * The station flow under contention (plan step 31, lock table). Docker only: PGlite has one backend, so nothing waits.
 *
 * The matrix runs the application's own functions, not copies of their locks: for every ordered pair of operations on
 * one voter, the first is stopped after each of its statements in turn (support/pause.ts), the second is run until it
 * finishes or waits, and the first goes on. Those functions retry once after a deadlock, which would hide it from the
 * outcome, so PostgreSQL's deadlock counter is read when the matrix is done.
 */
process.env.DB_POOL_MAX = "12";
process.env.DB_ACQUIRE_TIMEOUT_MS = "20000";
import type { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { TARGET_SEED } from "../../contract/seed/target";
import { interleave, untilWaiting, type Outcome } from "../support/concurrency";
import { connect, testDb } from "../support/db";
import { pausedAfter, runWithStops } from "../support/pause";
import { csv } from "../support/roll-import";
import { loadTargetSeed } from "../support/seed";
import { sessionCookie } from "../support/session";
import { act, OPERATOR, scanStation, secondOperator, stored } from "../support/tps";
import { checkin, enrolMany, key, resetVotes } from "../support/voting";

const { getPool, query, withTx } = await import("@/server/db");
const { ApiError } = await import("@/server/http/errors");
const { deleteUser } = await import("@/server/adminuser");
const { closeVoting } = await import("@/server/election/admin");
const { deleteVoter, setBlacklisted } = await import("@/server/roll/admin");
const { importInTx } = await import("@/server/roll/import");
const { readRollFile } = await import("@/server/roll/import-file");
const { deleteOperator } = await import("@/server/tps/admin");
const C = await import("@/server/tps/checkin");
const { castOnline } = await import("@/server/voting/cast");
const { castKeyHash } = await import("@/server/voting/http");
const { castAtStation } = await import("@/server/voting/tps-cast");

const ADMIN = { accountId: TARGET_SEED.accounts.ADMIN.id, sessionId: 1, requestId: "tps-concurrency-test" };
/** Where the voter stands before the pair. Every pair runs in each state either of its operations needs to succeed. */
type State = "STALE" | "PENDING" | "APPROVED" | "NOT_OPEN";
type Voter = { voterId: number; accountId: number; enrolmentId: number; nim: string; checkinId: number };
/** `refusals`: every answer other than success that some interleaving gives; any other is a failure. */
type Op = { needs: State; run: (v: Voter) => Promise<unknown>; refusals: string[] };

let seq = 0;
const ballot = (v: Voter) => ({ electionId: 1, voterId: v.voterId, candidateId: 1, keyHash: castKeyHash(1, v.voterId, key()) });
const ref = (v: Voter) => ({ id: v.checkinId, electionId: 1, tpsId: 1 });
const OPS: Record<string, Op> = {
  "online cast": { needs: "STALE", run: (v) => castOnline(ballot(v)), refusals: ["ALREADY_VOTED", "ELECTION_NOT_OPEN", "VOTER_NOT_ELIGIBLE"] },
  "station cast": {
    needs: "APPROVED",
    run: (v) => castAtStation(ballot(v)),
    refusals: ["ALREADY_VOTED", "CHECKIN_EXPIRED", "CHECKIN_REQUIRED", "NOT_ELIGIBLE", "VOTING_CLOSED", "VOTING_NOT_OPEN"],
  },
  creation: {
    needs: "STALE",
    run: (v) => C.checkInByVoter({ electionId: 1, tpsId: 1, qrId: 1, voterId: v.voterId }, { accountId: v.accountId, requestId: "t" }),
    refusals: ["ALREADY_VOTED", "NOT_ELIGIBLE", "VOTING_CLOSED", "VOTING_NOT_OPEN"],
  },
  "operator's creation": {
    needs: "PENDING",
    run: (v) => C.checkInByOperator({ electionId: 1, tpsId: 1, voterId: v.voterId, source: "OPERATOR_SCAN" }, OPERATOR),
    refusals: ["ALREADY_VOTED", "NOT_ELIGIBLE", "VOTING_CLOSED", "VOTING_NOT_OPEN"],
  },
  approval: { needs: "PENDING", run: (v) => C.approveCheckin(ref(v), OPERATOR), refusals: ["CHECKIN_EXPIRED", "CHECKIN_NOT_FOUND", "CHECKIN_NOT_PENDING", "VOTING_CLOSED", "VOTING_NOT_OPEN"] },
  rejection: { needs: "PENDING", run: (v) => C.rejectCheckin(ref(v), "Identitas tidak sesuai", OPERATOR), refusals: ["CHECKIN_EXPIRED", "CHECKIN_NOT_FOUND", "CHECKIN_NOT_PENDING", "VOTING_CLOSED"] },
  "voter's cancel": { needs: "PENDING", run: (v) => C.cancelByVoter(v.checkinId, v.voterId, { accountId: v.accountId, requestId: "t" }), refusals: ["CHECKIN_EXPIRED", "CHECKIN_NOT_FOUND", "CHECKIN_NOT_OPEN"] },
  "operator's cancel": { needs: "APPROVED", run: (v) => C.cancelByOperator(ref(v), OPERATOR), refusals: ["CHECKIN_EXPIRED", "CHECKIN_NOT_FOUND", "CHECKIN_NOT_OPEN"] },
  blacklist: { needs: "PENDING", run: (v) => setBlacklisted(1, v.enrolmentId, true, "uji", ADMIN), refusals: ["NOT_FOUND"] },
  "voter delete": { needs: "NOT_OPEN", run: (v) => deleteVoter(1, v.enrolmentId, ADMIN), refusals: ["VOTER_HAS_VOTED", "VOTER_LOCKED", "VOTER_NOT_FOUND"] },
  "import commit": {
    needs: "STALE",
    run: (v) => {
      const file = readRollFile(new TextEncoder().encode(csv(`${v.nim},Nama ${++seq},Fakultas Contoh Ekonomi,,${2000 + (seq % 25)},,,`)));
      return withTx((tx) => importInTx(tx, 1, file, "0".repeat(64), ADMIN), { retry: true });
    },
    refusals: ["VOTING_ENDED"],
  },
  close: { needs: "PENDING", run: () => closeVoting(1, ADMIN), refusals: ["ELECTION_NOT_OPEN", "ELECTION_SEALED"] },
};
const NAMES = Object.keys(OPS);

const one = async (sql: string, params: unknown[] = []) => (await query(sql, params)).rows[0];

describe.skipIf(testDb().engine === "pglite")("the station flow under contention (Docker)", () => {
  let observer: Client;
  beforeAll(async () => {
    await loadTargetSeed();
    observer = await connect();
  });
  afterAll(() => observer?.end());

  /** Deadlocks of this file's database so far. Ends the pool, as a backend reports its last statistics when it exits; the next query opens another. */
  async function deadlocks(): Promise<number> {
    await getPool().end();
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("pemira.db.pool")];
    await vi.waitFor(async () => expect((await observer.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()")).rows).toEqual([]), 5000);
    return (await observer.query("SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname = current_database()")).rows[0].n;
  }

  /** Election 1 as seeded and one voter of ours in `state`; the voter is enrolled again when a pair deleted them. */
  async function prepare(state: State): Promise<Voter> {
    await resetVotes();
    const find = () => one("SELECT v.id AS voter_id, a.id AS account_id, ev.id AS enrolment_id, v.nim FROM voters v JOIN election_voters ev ON ev.voter_id = v.id AND ev.election_id = 1 JOIN user_accounts a ON a.voter_id = v.id WHERE v.nim = 'S220000001'");
    if (!(await find())) await enrolMany(1);
    const r = await find();
    const checkinId = await checkin(r.voter_id, state === "APPROVED" ? "APPROVED" : "PENDING", state === "STALE" ? -1 : 10);
    if (state === "NOT_OPEN") await query("UPDATE elections SET status = 'CAMPAIGN', voting_start_at = now() + interval '1 day' WHERE id = 1");
    return { voterId: r.voter_id, accountId: r.account_id, enrolmentId: r.enrolment_id, nim: r.nim, checkinId };
  }

  /** What must hold after any two of them, in any order. */
  async function problems(v: Voter): Promise<string[]> {
    const f = await one(
      `SELECT (SELECT count(*) FROM votes WHERE election_id = 1) AS votes, (SELECT count(*) FROM votes WHERE election_id = 1 AND channel = 'TPS') AS tps_votes,
              (SELECT count(*) FROM voter_status WHERE election_id = 1 AND has_voted) AS voted, s.is_eligible, s.voter_id IS NOT NULL AS enrolled, e.admin_closed_at IS NOT NULL AS closed,
              (SELECT count(*) FROM tps_checkins WHERE voter_id = $1 AND status = 'USED') AS used,
              (SELECT count(*) FROM tps_checkins WHERE voter_id = $1 AND status IN ('PENDING', 'APPROVED')) AS open,
              (SELECT count(*) FROM tps_checkins WHERE voter_id = $1 AND (status IN ('PENDING', 'APPROVED')) <> (ended_at IS NULL)) AS torn,
              (SELECT count(*) FROM tps_checkins WHERE status = 'USED' AND used_at IS DISTINCT FROM s.voted_at) AS mistimed
         FROM elections e LEFT JOIN voter_status s ON s.election_id = e.id AND s.voter_id = $1 WHERE e.id = 1`,
      [v.voterId],
    );
    const out: string[] = [];
    if (f.votes > 1 || f.votes !== f.voted) out.push(`${f.votes} votes, ${f.voted} voted`);
    if (f.used !== f.tps_votes) out.push(`${f.used} USED check-ins, ${f.tps_votes} station votes`);
    if (f.open > 1) out.push(`${f.open} open check-ins`);
    if (f.open > 0 && (f.voted || f.closed || !f.enrolled || !f.is_eligible)) out.push(`an open check-in of a voter who voted ${f.voted}, eligible ${f.is_eligible}, enrolled ${f.enrolled}, closed ${f.closed}`);
    if (f.torn > 0 || f.mistimed > 0) out.push("a check-in whose times do not fit its status");
    return out;
  }

  const refusal = (o: Outcome): string | null => (o.status === "fulfilled" ? null : o.reason instanceof ApiError && o.reason.status < 500 ? o.reason.code : `not a refusal: ${String(o.reason)}`);

  describe("tps.rule.lock-order-pairs", () => {
    const succeeded = new Set<string>();
    let runs = 0;
    let waits = 0;
    test.each(NAMES)("%s first, then each of the others", { timeout: 240_000 }, async (first) => {
      const wrong: string[] = [];
      for (const second of NAMES) {
        const states = new Set([OPS[first].needs, OPS[second].needs]);
        for (const state of states) {
          for (let k = 1; ; k++) {
            const v = await prepare(state);
            const a = pausedAfter(k, () => OPS[first].run(v));
            const r = await interleave(observer, a.operation, () => OPS[second].run(v));
            const where = `${state}: ${first} stopped after ${k}, ${second}`;
            for (const [name, o] of [[first, r.first], [second, r.second]] as const) {
              const code = refusal(o);
              if (code === null) succeeded.add(name);
              else if (!OPS[name].refusals.includes(code)) wrong.push(`${where}: ${name} answered ${code}`);
            }
            wrong.push(...(await problems(v)).map((p) => `${where}: ${p}`));
            runs++;
            if (r.secondWaited) waits++;
            if (!a.reached()) break;
          }
        }
      }
      expect(wrong).toEqual([]);
    });

    test("the matrix was a real one: every operation succeeded somewhere, and they did wait for each other", () => {
      expect([...succeeded].sort()).toEqual([...NAMES].sort());
      expect(runs).toBeGreaterThan(NAMES.length ** 2 * 3);
      expect(waits).toBeGreaterThan(runs / 10);
    });

    test("PostgreSQL saw no deadlock, not even one a retry hid", async () => {
      expect(await deadlocks()).toBe(0);
    });
  });

  describe("two operators", () => {
    beforeEach(resetVotes);

    test("tps.rule.second-operator-gets-409", async () => {
      const [one1, two] = [await sessionCookie(TARGET_SEED.accounts.TPS_OPERATOR.id), (await secondOperator(1, "operator.kedua.uji")).cookie];
      const pair = async (state: "PENDING" | "APPROVED", a: Parameters<typeof act>[2], b: Parameters<typeof act>[2]) => {
        const id = await checkin(1, state);
        const r = await Promise.all([act(one1, id, a), act(two, id, b)]);
        const row = await stored(id);
        await query("DELETE FROM tps_checkins");
        return { r, row };
      };
      for (let i = 0; i < 10; i++) {
        for (const [a, b] of [["approve", "approve"], ["approve", "reject"], ["reject", "approve"], ["reject", "reject"]] as const) {
          const { r, row } = await pair("PENDING", a, b);
          expect(r.map((x) => x.status).sort()).toEqual([200, 409]);
          const [won, lost] = r[0].status === 200 ? r : [r[1], r[0]];
          expect(won.body.data.checkin.status).toBe(row.status);
          expect(lost.body).toMatchObject({ code: "CHECKIN_NOT_PENDING", details: { current_status: row.status, acted_by_me: false } });
        }
        // An approval that is withdrawn: the other operator's approve is refused whichever came first.
        const { r, row } = await pair("APPROVED", "approve", "cancel");
        expect([r[0].status, r[1].status, row.status]).toEqual([409, 200, "CANCELLED"]);
        expect(r[0].body.code).toBe("CHECKIN_NOT_PENDING");
      }
      expect((await one("SELECT count(*) AS n FROM admin_audit_log WHERE action IN ('tps.checkin.approve', 'tps.checkin.reject')")).n).toBeGreaterThanOrEqual(40);
    });

    test("two stations scanned at once: one check-in, and the other scan is told where it is", async () => {
      const cookie = await sessionCookie(TARGET_SEED.accounts.STUDENT.id);
      const r = await Promise.all(Array.from({ length: 8 }, (_, i) => scanStation(cookie, 1 + (i % 2))));
      expect(r.map((x) => x.status).sort()).toEqual([200, 200, 200, 201, 409, 409, 409, 409]);
      expect((await one("SELECT count(*) AS n FROM tps_checkins")).n).toBe(1);
    });

    test("deleting an operator's account while that operator acts: neither fails, and there is no deadlock", async () => {
      const before = await deadlocks();
      for (const [first, by] of [["delete", "operators"], ["approve", "operators"], ["delete", "users"], ["approve", "users"]] as const) {
        for (let k = 1; ; k++) {
          await query("DELETE FROM tps_checkins");
          const { id: account } = await secondOperator(1, `operator.hapus.${by}.${first}.${k}`);
          const [old, waiting] = [await checkin(3, "APPROVED"), await checkin(1, "PENDING")];
          await query("UPDATE tps_checkins SET approved_by_id = $2 WHERE id = $1", [old, account]);
          const actor = { accountId: account, requestId: "t" };
          const remove = () => (by === "operators" ? deleteOperator(1, account, ADMIN) : deleteUser(account, ADMIN));
          const approve = async () => {
            await C.cancelByOperator({ id: old, electionId: 1, tpsId: 1 }, actor);
            await C.approveCheckin({ id: waiting, electionId: 1, tpsId: 1 }, actor);
          };
          const p = pausedAfter(k, first === "delete" ? remove : approve);
          const r = await interleave(observer, p.operation, first === "delete" ? approve : remove);
          const [removed, approved] = first === "delete" ? [r.first, r.second] : [r.second, r.first];
          expect(refusal(removed)).toBeNull();
          expect([null, "SESSION_REVOKED"]).toContain(refusal(approved)); // the account is gone: sign in again
          expect((await stored(waiting)).approved_by_id).toBeNull();
          if (!p.reached()) break;
        }
      }
      expect(await deadlocks()).toBe(before);
    });

    // Deleting an account locks the check-ins it knows of without the election or the voter, so it can still meet the
    // others in a circle. PostgreSQL then ends one of the two and the retry runs it again: both end properly.
    const accountGone = async (id: number) => (await one("SELECT count(*) AS n FROM user_accounts WHERE id = $1", [id])).n === 0;
    const noVote = async () => expect((await one("SELECT (SELECT count(*) FROM votes WHERE election_id = 1) + (SELECT count(*) FROM voter_status WHERE election_id = 1 AND has_voted) AS n")).n).toBe(0);

    test.each(["cancel", "delete"] as const)("an account deleted while its operator cancels a check-in approved in the meantime, the %s waiting first: a deadlock, solved by the retry", async (waitsFirst) => {
      const before = await deadlocks();
      const { id: account } = await secondOperator(1, `operator.lingkar.${waitsFirst}`);
      const actor = { accountId: account, requestId: "t" };
      const id = await checkin(1, "PENDING");
      const at = { id, electionId: 1, tpsId: 1 };
      const remove = runWithStops([/FROM tps_checkins WHERE approved_by_id/, /FROM user_accounts WHERE id = ANY/], () => deleteOperator(1, account, ADMIN));
      await remove.stops[0].reached;
      await C.approveCheckin(at, actor); // the delete has looked already
      remove.stops[0].go();
      await remove.stops[1].reached;
      const cancel = runWithStops([/SET status = 'CANCELLED'/], () => C.cancelByOperator(at, actor));
      await cancel.stops[0].reached;
      const order = waitsFirst === "cancel" ? [cancel.stops[0], remove.stops[1]] : [remove.stops[1], cancel.stops[0]];
      order[0].go();
      await untilWaiting(observer);
      order[1].go();

      expect(refusal(await remove.outcome)).toBeNull();
      const cancelled = refusal(await cancel.outcome);
      expect([null, "SESSION_REVOKED"]).toContain(cancelled); // the account is gone: sign in again
      const row = await stored(id);
      expect([row.status, row.ended_at === null, row.approved_by_id]).toEqual(cancelled === null ? ["CANCELLED", false, null] : ["APPROVED", true, null]);
      expect(await accountGone(account)).toBe(true);
      await noVote();
      expect(await deadlocks()).toBe(before + 1);
    });

    test("an account deleted while voting is closed, its check-ins in another order on disk: a deadlock, solved by the retry", async () => {
      const before = await deadlocks();
      const { id: account } = await secondOperator(1, "operator.lingkar.tutup");
      await query("TRUNCATE tps_checkins"); // so that the order on disk is the order of the updates below
      const [a, b, c] = [await checkin(6, "APPROVED"), await checkin(3, "APPROVED"), await checkin(1, "APPROVED")];
      for (const id of [c, a, b]) await query("UPDATE tps_checkins SET approved_by_id = $2 WHERE id = $1", [id, account]);
      expect((await query("SELECT id FROM tps_checkins ORDER BY ctid")).rows.map((r) => r.id)).toEqual([c, a, b]);
      await query("ANALYZE tps_checkins"); // with older statistics the close may use a bitmap scan, which starts with a: no circle
      const holder = await connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT 1 FROM tps_checkins WHERE id = $1 FOR UPDATE", [b]);
        const remove = runWithStops([], () => deleteOperator(1, account, ADMIN)); // holds a, waits for b
        await untilWaiting(observer, 1);
        const close = runWithStops([], () => closeVoting(1, ADMIN)); // holds c, waits for a
        await untilWaiting(observer, 2);
        await holder.query("COMMIT");
        expect([refusal(await remove.outcome), refusal(await close.outcome)]).toEqual([null, null]);
      } finally {
        await holder.end();
      }
      const rows = (await query("SELECT status::text AS status, approved_by_id, ended_at IS NOT NULL AS ended FROM tps_checkins")).rows;
      expect(rows).toEqual(Array(3).fill({ status: "EXPIRED", approved_by_id: null, ended: true }));
      expect(await one("SELECT status::text AS status, admin_closed_at IS NOT NULL AS closed, sealed_at IS NOT NULL AS sealed FROM elections WHERE id = 1")).toEqual({ status: "VOTING_CLOSED", closed: true, sealed: true });
      expect(await accountGone(account)).toBe(true);
      await noVote();
      expect(await deadlocks()).toBe(before + 1);
    });
  });
});
