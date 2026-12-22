/**
 * The cast under contention (plan step 22; docs/tps-flow.md). Docker only: PGlite has one backend, so nothing
 * ever waits there.
 *
 * No deadlock may happen at all. The pair tests run their transactions without the deadlock retry, so there one is a
 * failure by itself; `castOnline` and the endpoint retry once, which could hide it, so PostgreSQL's own deadlock counter
 * of this file's database is checked at the end (the first test proves that it counts).
 *
 * Operations of later steps (check-in, import, roll management, close, seal) are played as transactions that take
 * exactly their row of the lock table through src/server/locks.ts and write what the plan says they write; those
 * steps repeat the pairs with the real code.
 */
process.env.DB_POOL_MAX = "20";
process.env.DB_ACQUIRE_TIMEOUT_MS = "20000";
import type { Client } from "pg";
import { CAST_LIMIT_PER_VOTER } from "@/config/voting";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { dispatch } from "../support/dispatch";
import { connect, testDb } from "../support/db";
import { barrier, gate, interleave, untilWaiting, type Operation } from "../support/concurrency";
import { runWithStops } from "../support/pause";
import { loadTargetSeed } from "../support/seed";
import { sessionCookie } from "../support/session";
import { cast, checkin, enrolMany, key, resetVotes, tally, total } from "../support/voting";

const { getPool, query, withTx } = await import("@/server/db");
const { manualClock, withClock } = await import("@/server/clock");
const L = await import("@/server/locks");
const { castOnline, castOnlineInTx, confirmationOfEarlierCast, recordVote } = await import("@/server/voting/cast");
const { castKeyHash } = await import("@/server/voting/http");
const { getReceipt } = await import("@/server/voting/receipt");
const { castAtStation, castAtStationInTx } = await import("@/server/voting/tps-cast");
type Tx = Parameters<Parameters<typeof withTx>[0]>[0];

const one = async (sql: string, params: unknown[] = []) => (await query(sql, params)).rows[0];
const online = (voterId: number, candidateId = 1, k = key()) => ({ electionId: 1, voterId, candidateId, keyHash: castKeyHash(1, voterId, k) });

describe.skipIf(testDb().engine === "pglite")("casts under contention (Docker)", () => {
  let observer: Client;
  let many: { voterId: number; cookie: string }[];

  beforeAll(async () => {
    await loadTargetSeed();
    observer = await connect();
    const enrolled = await enrolMany(200);
    many = [];
    for (const e of enrolled) many.push({ voterId: e.voterId, cookie: await sessionCookie(e.accountId) });
  });
  afterAll(async () => {
    if (!observer) return;
    try {
      expect(deadlocksAtStart).toBeDefined();
      await getPool().end(); // a backend reports its last statistics when it exits
      delete (globalThis as Record<symbol, unknown>)[Symbol.for("pemira.db.pool")]; // the setup file ends it otherwise
      await vi.waitFor(async () => expect((await observer.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()")).rows).toEqual([]), 5000);
      expect(await deadlocks()).toBe(deadlocksAtStart);
    } finally {
      await observer.end();
    }
  });
  beforeEach(async () => {
    await resetVotes();
    await query("DELETE FROM auth_throttle");
  });

  let deadlocksAtStart: number | undefined;
  const deadlocks = async (): Promise<number> => (await observer.query("SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname = current_database()")).rows[0].n;

  test("the deadlock counter counts a deadlock", async () => {
    const before = await deadlocks();
    const both = barrier(2);
    const lock = async (first: number, second: number) => {
      const c = await connect();
      try {
        await c.query("BEGIN");
        await c.query("SELECT 1 FROM voters WHERE id = $1 FOR UPDATE", [first]);
        await both();
        await c.query("SELECT 1 FROM voters WHERE id = $1 FOR UPDATE", [second]);
      } finally {
        await c.end();
      }
    };
    const r = await Promise.allSettled([lock(1, 2), lock(2, 1)]);
    expect(r.filter((x) => x.status === "rejected").map((x) => (x as PromiseRejectedResult).reason.code)).toEqual(["40P01"]);
    await vi.waitFor(async () => expect(await deadlocks()).toBe(before + 1), 5000);
    deadlocksAtStart = before + 1;
  });

  test("50 parallel casts for one voter give exactly one vote, with one key or with fifty", async () => {
    // The engine itself: more at once than the routes' throttle lets through (next test).
    const start = barrier(50);
    const send = async (c: Parameters<typeof castOnline>[0]) => {
      await start();
      return castOnline(c);
    };
    const different = await Promise.allSettled(Array.from({ length: 50 }, (_, i) => send(online(many[0].voterId, 1 + (i % 2)))));
    expect(different.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(different.filter((r) => r.status === "rejected" && r.reason.code === "ALREADY_VOTED")).toHaveLength(49);
    expect(total(await tally())).toBe(1);

    await resetVotes();
    const mine = online(many[0].voterId, 1);
    const same = await Promise.all(Array.from({ length: 50 }, () => castOnline(mine)));
    expect(new Set(same.map((r) => JSON.stringify(r))).size).toBe(1);
    expect(await tally()).toEqual({ 1: 1 });
  });

  test("50 parallel casts over HTTP: one vote, and no answer that says it is not recorded", async () => {
    const me = many[0].cookie;
    const k = key();
    const answers = await Promise.all(Array.from({ length: 50 }, () => cast(me, 1, k)));
    expect(new Set(answers.map((r) => r.status).filter((s) => s !== 429))).toEqual(new Set([200]));
    expect(answers.filter((r) => r.status === 200).length).toBeGreaterThanOrEqual(CAST_LIMIT_PER_VOTER);
    expect(await tally()).toEqual({ 1: 1 });
    expect((await cast(me, 1, k)).status).toBe(200); // the confirmation, over the limit
  });

  test("200 distinct voters lose no vote", async () => {
    const r = await Promise.all(many.map((v, i) => cast(v.cookie, i % 4 === 0 ? 2 : 1)));
    expect(r.filter((x) => x.status !== 200)).toEqual([]);
    expect(await tally()).toEqual({ 1: 150, 2: 50 });
    expect((await one("SELECT count(*) AS n FROM voter_status WHERE election_id = 1 AND has_voted")).n).toBe(200);
  });

  const read = (path: string) => dispatch(`http://localhost/api/v1${path}`);
  const READS = ["/elections/current", "/elections", "/elections/1/phases", "/elections/1/candidates"];
  const readAll = () => Promise.all(READS.map(async (p) => (await read(p)).status));
  /** Fails instead of hanging when `p` waits for something that is held until after it. */
  const promptly = <T>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error("a public read waited on a cast")), 5000))]);

  test("exactly at the scheduled open and close: no deadlock, no lost vote, and no read waits on a cast", async () => {
    const open = new Date(Math.floor(Date.now() / 1000) * 1000 - 3_600_000);
    const close = new Date(open.getTime() + 7_200_000);
    await query("UPDATE elections SET status = 'QUIET_PERIOD', voting_start_at = $1, voting_end_at = $2 WHERE id = 1", [open, close]);
    const status = async () => (await one("SELECT status::text AS s FROM elections WHERE id = 1")).s;

    // Open: 60 casts and 40 rounds of reads leave the barrier together at the opening instant.
    const at = barrier(100);
    const casts = many.slice(0, 60).map(async (v, i) => {
      await at();
      return withClock(open, () => castOnline(online(v.voterId, 1 + (i % 2))));
    });
    const reads = Array.from({ length: 40 }, async () => {
      await at();
      return withClock(open, readAll);
    });
    expect((await Promise.all(casts)).every((c) => c.voted)).toBe(true);
    expect((await Promise.all(reads)).flat().every((s) => s === 200)).toBe(true);
    expect(await status()).toBe("VOTING_OPEN");
    expect(await tally()).toEqual({ 1: 30, 2: 30 });

    // Close: a cast accepted one millisecond before the end is still uncommitted when the end comes.
    const voted = gate();
    const release = gate();
    const inFlight = withTx(async (tx) => {
      const r = await withClock(new Date(close.getTime() - 1), () => castOnlineInTx(tx, online(many[60].voterId)));
      voted.open();
      await release.opened;
      return r;
    });
    await voted.opened;
    try {
      expect(await promptly(withClock(close, readAll))).toEqual([200, 200, 200, 200]);
      expect(await status()).toBe("VOTING_CLOSED"); // the read's lazy update passed the uncommitted cast
      const late = await promptly(Promise.allSettled(many.slice(61, 121).map((v) => withClock(close, () => castOnline(online(v.voterId))))));
      expect(late.every((r) => r.status === "rejected" && r.reason.code === "ELECTION_NOT_OPEN")).toBe(true);
    } finally {
      release.open();
    }
    expect(await inFlight).toMatchObject({ voted: true });
    expect(total(await tally())).toBe(61);
  });

  test("a cast that waited past the end of voting is refused", async () => {
    const end = new Date(Date.now() + 60_000);
    await query("UPDATE elections SET voting_end_at = $1 WHERE id = 1", [end]);
    const clock = manualClock(new Date(end.getTime() - 1));
    const held = gate();
    const release = gate();
    const holder = withTx(async (tx) => {
      await L.lockElectionKeyShare(tx, 1);
      await L.lockVoterStatus(tx, 1, [1]);
      held.open();
      await release.opened;
    });
    await held.opened;
    const late = withClock(clock.now, () => castOnline(online(1))).catch((e: unknown) => e);
    await untilWaiting(observer);
    clock.set(end);
    release.open();
    await holder;
    expect(await late).toMatchObject({ status: 400, code: "ELECTION_NOT_OPEN" });
    expect(await tally()).toEqual({});
  });

  describe.each([
    { how: "online", run: castOnline, inTx: castOnlineInTx, closed: "ELECTION_NOT_OPEN" },
    { how: "at a station", run: castAtStation, inTx: castAtStationInTx, closed: "VOTING_CLOSED" },
  ] as const)("a cast sent again after the end, $how", ({ how, run, inTx, closed }) => {
    const end = new Date(Date.now() + 60_000);
    const inTime = <T>(f: () => T): T => withClock(new Date(end.getTime() - 100), f);
    const late = <T>(f: () => T): T => withClock(new Date(end.getTime() + 900), f);
    beforeEach(async () => {
      await query("UPDATE elections SET voting_end_at = $1 WHERE id = 1", [end]);
      if (how === "at a station") await checkin(1, "APPROVED");
    });
    const code = (o: PromiseSettledResult<unknown>) => (o.status === "rejected" ? (o.reason as { code?: string }).code : "accepted");

    test("while the first is uncommitted: waits, and gets the outcome of the vote that counts", async () => {
      const mine = online(1);
      const first = runWithStops([/INSERT INTO votes/], () => inTime(() => run(mine)));
      await first.stops[0].reached;
      const again = runWithStops([], () => late(() => run(mine)));
      const other = runWithStops([], () => late(() => run(online(1, 2))));
      const early = await Promise.race([again.outcome, other.outcome, untilWaiting(observer, 2)]);
      first.stops[0].go();
      const recorded = await first.outcome;
      expect(early).toBeUndefined(); // neither was answered before the first cast had committed
      expect(recorded).toMatchObject({ status: "fulfilled", value: { voted: true } });
      expect(await again.outcome).toEqual(recorded);
      expect(code(await other.outcome)).toBe("ALREADY_VOTED");
      expect(await tally()).toEqual({ 1: 1 });
    });

    test("the first commits between the read and the probe: the confirmation, too", async () => {
      const mine = online(1);
      const first = runWithStops([/INSERT INTO votes/], () => inTime(() => run(mine)));
      await first.stops[0].reached;
      const again = runWithStops([/AS has_voted\s+FROM elections/], () => late(() => run(mine)));
      await again.stops[0].reached;
      first.stops[0].go();
      const recorded = await first.outcome;
      again.stops[0].go();
      expect(await again.outcome).toEqual(recorded);
      expect(await tally()).toEqual({ 1: 1 });
    });

    test("the first is rolled back: refused as closed, and no vote is written after the end", async () => {
      const mine = online(1);
      const cast = gate();
      const release = gate();
      const first = withTx(async (tx) => {
        await inTime(() => inTx(tx, mine));
        cast.open();
        await release.opened;
        throw new Error("lost");
      }).catch((e: Error) => e.message);
      await cast.opened;
      const again = runWithStops([], () => late(() => run(mine)));
      const early = await Promise.race([again.outcome, untilWaiting(observer)]);
      release.open();
      expect(await first).toBe("lost");
      expect(early).toBeUndefined(); // it waited for the first cast's end
      expect(code(await again.outcome)).toBe(closed);
      expect(await tally()).toEqual({});
      expect(await one("SELECT has_voted, voted_at FROM voter_status WHERE election_id = 1 AND voter_id = 1")).toEqual({ has_voted: false, voted_at: null });
    });

    test("the receipt, while a cast is uncommitted: pending, at once; then what became of it", async () => {
      const none = { has_voted: false, method: null, voted_at: null, signed: false, pending: false };
      expect(await getReceipt(1, 1)).toEqual(none);
      for (const commits of [false, true]) {
        const [cast, release] = [gate(), gate()];
        const first = withTx(async (tx) => {
          await inTime(() => inTx(tx, online(1)));
          cast.open();
          await release.opened;
          if (!commits) throw new Error("lost");
        }).catch(() => {});
        await cast.opened;
        try {
          expect(await promptly(late(() => getReceipt(1, 1)))).toEqual({ ...none, pending: true });
          expect(await promptly(getReceipt(1, 2))).toEqual(none); // another voter's is not affected
        } finally {
          release.open();
        }
        await first;
        expect(await getReceipt(1, 1)).toEqual(commits ? { has_voted: true, method: how === "online" ? "ONLINE" : "TPS", voted_at: expect.any(Date), signed: false, pending: false } : none);
      }
      expect(await getReceipt(1, 987654321)).toEqual(none); // not enrolled
    });

    test("nothing in progress: refused without waiting for the seal's lock, many at once too", async () => {
      const seal = await connect();
      try {
        await seal.query("BEGIN");
        await seal.query("SELECT 1 FROM elections WHERE id = 1 FOR UPDATE");
        const refused = await promptly(Promise.allSettled(Array.from({ length: 10 }, () => late(() => run(online(1))))));
        expect(refused.map(code)).toEqual(Array(10).fill(closed));
      } finally {
        await seal.end();
      }
      expect(await tally()).toEqual({});
    });

    // The other way round, that a seal gets its lock however many of these are sent: seal-not-delayed.test.ts.
    test("the voter has voted: answered without waiting for the seal's lock, many at once too", async () => {
      const mine = online(1);
      const recorded = await inTime(() => run(mine));
      const seal = await connect();
      try {
        await seal.query("BEGIN");
        await seal.query("SELECT 1 FROM elections WHERE id = 1 FOR UPDATE");
        const answers = await promptly(Promise.allSettled(Array.from({ length: 10 }, (_, i) => late(() => run(i % 2 ? mine : online(1))))));
        expect(answers.filter((_, i) => i % 2).map((a) => a.status === "fulfilled" && a.value)).toEqual(Array(5).fill(recorded));
        expect(answers.filter((_, i) => i % 2 === 0).map(code)).toEqual(Array(5).fill("ALREADY_VOTED"));
      } finally {
        await seal.end();
      }
      expect(await tally()).toEqual({ 1: 1 });
    });

    const moveEnd = () => query("UPDATE elections SET voting_end_at = $1 WHERE id = 1", [new Date(end.getTime() - 200)]);

    test.each([
      ["the election lock", /FROM elections WHERE id = \$1 FOR KEY SHARE/],
      ["the voter's row lock", /FROM voter_status WHERE [\s\S]* FOR UPDATE/],
    ])("the end is moved into the past while the first cast holds %s: no refusal is followed by a vote", async (_lock, held) => {
      const mine = online(1);
      const first = runWithStops([held], () => inTime(() => run(mine)));
      await first.stops[0].reached;
      await moveEnd();
      const again = runWithStops([], () => inTime(() => run(mine)));
      expect(await Promise.race([again.outcome, untilWaiting(observer)])).toBeUndefined(); // the first is undecided: nothing is said yet
      expect(await promptly(getReceipt(1, 1))).toMatchObject({ has_voted: false, pending: true });
      first.stops[0].go();
      expect(code(await first.outcome)).toBe(closed);
      expect(code(await again.outcome)).toBe(closed);
      expect(await getReceipt(1, 1)).toMatchObject({ has_voted: false, pending: false });
      expect(await tally()).toEqual({});
    });

    test("the end is moved once the first cast is accepted: it counts, and the repeat gets its confirmation", async () => {
      const mine = online(1);
      const first = runWithStops([/INSERT INTO votes/], () => inTime(() => run(mine)));
      await first.stops[0].reached;
      await moveEnd();
      const again = runWithStops([], () => inTime(() => run(mine)));
      expect(await Promise.race([again.outcome, untilWaiting(observer)])).toBeUndefined();
      first.stops[0].go();
      const recorded = await first.outcome;
      expect(recorded).toMatchObject({ status: "fulfilled", value: { voted: true } });
      expect(await again.outcome).toEqual(recorded);
      expect(await tally()).toEqual({ 1: 1 });
    });
  });

  describe("the online cast against every operation of the lock table, on one voter, in both orders", () => {
    const V = 1;
    const ACCOUNT = 3;
    const op = (body: (tx: Tx, atBarrier: () => Promise<void>) => Promise<unknown>): Operation => (atBarrier) => withTx((tx) => body(tx, atBarrier));

    const castOp = op(async (tx, pause) => {
      const r = await castOnlineInTx(tx, online(V));
      await pause();
      return r;
    });
    const checkinLocks = async (tx: Tx) => {
      await L.lockElectionKeyShare(tx, 1);
      const [vs] = await L.lockVoterStatus(tx, 1, [V]);
      return { vs, open: await L.lockOpenCheckins(tx, 1, V) };
    };
    const lockAccount = async (tx: Tx) => {
      await L.lockAccounts(tx, [ACCOUNT]);
      await L.lockSessionsOfAccounts(tx, [ACCOUNT], { unrevokedOnly: true });
    };

    /** `waits`: whether the lock table makes it and the cast exclude each other. */
    const OTHERS: { name: string; waits: boolean; before?: () => Promise<unknown>; run: Operation }[] = [
      { name: "another online cast", waits: true, run: castOp },
      {
        name: "a station cast",
        waits: true,
        before: () => checkin(V, "APPROVED"),
        run: op(async (tx, pause) => {
          const { vs, open } = await checkinLocks(tx);
          const keyHash = castKeyHash(1, V, key());
          confirmationOfEarlierCast(vs, keyHash);
          const r = await recordVote(tx, { electionId: 1, voterId: V, candidateId: 2, keyHash, at: new Date(), method: "TPS", tpsId: open[0].tps_id });
          await tx.query("UPDATE tps_checkins SET status = 'USED', used_at = now(), ended_at = now() WHERE id = $1", [open[0].id]);
          await pause();
          return r;
        }),
      },
      {
        name: "creating a check-in",
        waits: true,
        run: op(async (tx, pause) => {
          await L.lockElectionKeyShare(tx, 1);
          const [vs] = await L.lockVoterStatus(tx, 1, [V]);
          if (!vs.has_voted) {
            await tx.query("INSERT INTO tps_checkins (election_id, tps_id, voter_id, status, source, expires_at) VALUES (1, 1, $1, 'PENDING', 'VOTER_SCAN', now() + interval '10 minutes')", [V]);
          }
          await pause();
        }),
      },
      {
        name: "approving a check-in",
        waits: true,
        before: () => checkin(V, "PENDING"),
        run: op(async (tx, pause) => {
          const { open } = await checkinLocks(tx);
          for (const c of open) await tx.query("UPDATE tps_checkins SET status = 'APPROVED', approved_at = now() WHERE id = $1", [c.id]);
          await pause();
        }),
      },
      {
        name: "editing the voter (roll lock)",
        waits: true,
        run: op(async (tx, pause) => {
          await L.lockRoll(tx, 1);
          await L.lockElectionKeyShare(tx, 1);
          await L.lockVoters(tx, [V]);
          await L.lockVoterStatus(tx, 1, [V]);
          await lockAccount(tx);
          await tx.query("UPDATE voters SET phone = '0800' WHERE id = $1", [V]);
          await pause();
        }),
      },
      {
        name: "blacklisting the voter",
        waits: true,
        before: () => checkin(V, "APPROVED"),
        run: op(async (tx, pause) => {
          await L.lockRoll(tx, 1);
          const { open } = await checkinLocks(tx);
          await lockAccount(tx);
          await tx.query("UPDATE voter_status SET is_eligible = false WHERE election_id = 1 AND voter_id = $1", [V]);
          for (const c of open) await tx.query("UPDATE tps_checkins SET status = 'CANCELLED', cancelled_by = 'ADMIN', ended_at = now() WHERE id = $1", [c.id]);
          await pause();
        }),
      },
      {
        name: "closing voting",
        waits: true,
        before: () => checkin(V, "PENDING"),
        run: op(async (tx, pause) => {
          await L.lockElectionForUpdate(tx, 1);
          await tx.query("UPDATE tps_checkins SET status = 'EXPIRED', ended_at = now() WHERE election_id = 1 AND status IN ('PENDING', 'APPROVED')");
          await tx.query("UPDATE elections SET status = 'VOTING_CLOSED', admin_closed_at = now() WHERE id = 1");
          await pause();
        }),
      },
      {
        name: "the lazy status update of a read",
        waits: false,
        run: op(async (tx, pause) => {
          await tx.query("UPDATE elections SET status = status WHERE id = 1");
          await pause();
        }),
      },
      {
        name: "sign-in",
        waits: false,
        run: op(async (tx, pause) => {
          await lockAccount(tx);
          await tx.query("UPDATE user_accounts SET last_login_at = now() WHERE id = $1", [ACCOUNT]);
          await pause();
        }),
      },
    ];

    const consistent = async () => {
      const r = await one(
        `SELECT (SELECT count(*) FROM votes WHERE election_id = 1) AS votes,
                (SELECT count(*) FROM voter_status WHERE election_id = 1 AND has_voted) AS voted,
                (SELECT count(*) FROM tps_checkins c JOIN voter_status s USING (election_id, voter_id)
                  WHERE s.has_voted AND c.status IN ('PENDING', 'APPROVED')) AS open_after_vote,
                (SELECT count(*) FROM votes WHERE election_id = 1 AND channel = 'TPS') AS station_votes,
                (SELECT count(*) FROM tps_checkins WHERE status = 'USED') AS used`,
      );
      expect(r.votes).toBe(r.voted);
      expect(r.votes).toBeLessThanOrEqual(1);
      expect(r.open_after_vote).toBe(0);
      expect(r.used).toBe(r.station_votes);
      return r.votes as number;
    };
    const refusal = (o: PromiseSettledResult<unknown>) => (o.status === "rejected" ? ((o.reason as { code?: string }).code ?? String(o.reason)) : null);

    for (const other of OTHERS) {
      test(`${other.name}: the cast first`, async () => {
        await other.before?.();
        const r = await interleave(observer, castOp, other.run);
        expect(refusal(r.first)).toBeNull();
        const votesAgain = other.name.includes("cast");
        expect(refusal(r.second)).toBe(votesAgain ? "ALREADY_VOTED" : null);
        expect(r.secondWaited).toBe(other.waits);
        expect(await consistent()).toBe(1);
      });
      test(`${other.name}: the cast second`, async () => {
        await other.before?.();
        const r = await interleave(observer, other.run, castOp);
        expect(refusal(r.first)).toBeNull();
        const expected: Record<string, string> = {
          "another online cast": "ALREADY_VOTED",
          "a station cast": "ALREADY_VOTED",
          "blacklisting the voter": "VOTER_NOT_ELIGIBLE",
          "closing voting": "ELECTION_NOT_OPEN",
        };
        expect(refusal(r.second)).toBe(expected[other.name] ?? null);
        expect(r.secondWaited).toBe(other.waits);
        const lost = ["blacklisting the voter", "closing voting"].includes(other.name);
        expect(await consistent()).toBe(lost ? 0 : 1);
      });
    }

    test("a results read never waits for a cast: its NOWAIT lock answers busy", async () => {
      const r = await interleave(observer, castOp, op((tx) => L.lockElectionForUpdateNoWait(tx, 1)));
      expect(r.second).toEqual({ status: "fulfilled", value: { kind: "busy" } });
      expect(r.secondWaited).toBe(false);
    });

    test("the import, committing over the voter's roll row, and the cast both complete, in both orders", async () => {
      const importOp = op(async (tx, pause) => {
        await L.lockRoll(tx, 1);
        await L.lockElectionKeyShare(tx, 1);
        await tx.query("INSERT INTO voters (nim, name, voter_type) VALUES ('2000000001', 'Nama Baru', 'STUDENT') ON CONFLICT (nim) DO UPDATE SET name = EXCLUDED.name");
        await tx.query("INSERT INTO election_voters (election_id, voter_id, nim) VALUES (1, $1, '2000000001') ON CONFLICT DO NOTHING", [V]);
        await tx.query("INSERT INTO voter_status (election_id, voter_id) VALUES (1, $1) ON CONFLICT DO NOTHING", [V]);
        await pause();
      });
      const first = await interleave(observer, importOp, castOp);
      expect([refusal(first.first), refusal(first.second), first.secondWaited]).toEqual([null, null, false]); // the voter never waits for the import
      expect(await consistent()).toBe(1);
      await resetVotes();
      const second = await interleave(observer, castOp, importOp);
      // `ON CONFLICT DO NOTHING` waits for an uncommitted cast of a voter it meets, for as long as that cast takes. It
      // holds no lock a cast needs (it leaves existing roll and status rows alone), so this cannot become a cycle.
      expect([refusal(second.first), refusal(second.second), second.secondWaited]).toEqual([null, null, true]);
      expect(await consistent()).toBe(1);
    });
  });
});
