/**
 * Station votes, against someone with the whole database (plan step 31): the attacks of stored-data.test.ts and
 * sealed-data.test.ts on votes that went through the real station flow (check-in by scan, by the operator's scan and by
 * NIM, approval, cast), with what that flow adds as attack material: the order and the times of the check-ins and their
 * audit rows. Among larger stations are three with 1, 3 and 4 votes. Docker only.
 *
 * The seal is really random, so check (d) at the end, with its limit of three standard errors, fails by chance in about
 * 0.5 % of the runs. Run a failure again before believing it, and never widen a limit.
 */
process.env.DB_POOL_MAX = "12";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { TARGET_SEED } from "../contract/seed/target";
import { connect, testDb } from "../integration/support/db";
import { storedGroups } from "../integration/support/results";
import { loadTargetSeed } from "../integration/support/seed";
import { OPERATOR } from "../integration/support/tps";
import { api, enrolMany, key, resetVotes } from "../integration/support/voting";
import { ballotsFrom, linkProbe, orderJoin, rowLockJoin, timestampJoin, transactionJoin, voted, voterSideTables } from "./lib/attacks";
import { scoreAttack, seeded, shuffled, spearman, type Guess } from "./lib/score";

const { query } = await import("@/server/db");
const { withClock } = await import("@/server/clock");
const { closeVoting } = await import("@/server/election/admin");
const C = await import("@/server/tps/checkin");
const { castOnline } = await import("@/server/voting/cast");
const { castKeyHash } = await import("@/server/voting/http");
const { castAtStation } = await import("@/server/voting/tps-cast");

const E = 1;
const MINUTE = 60_000;
/** Votes per station; `null` is the online channel. The small ones are published only inside a larger group. */
const SMALL = [1, 3, 4];
const LARGE = [150, 100];
const ONLINE = 100;
const VOTERS = ONLINE + [...LARGE, ...SMALL].reduce((a, b) => a + b, 0);

describe.skipIf(testDb().engine === "pglite")("station votes (Docker)", () => {
  let c: Client;
  let people: { voterId: number; accountId: number }[];
  let stations: number[];

  /** Everybody votes as `choose` says, over two days, in an order unrelated to ids and to that of the check-ins. */
  async function vote(random: () => number, choose: (i: number) => number): Promise<Map<number, number>> {
    await resetVotes();
    await query("DELETE FROM admin_audit_log");
    // Free space left by an earlier round (the seal rewrites and vacuums `votes`) would be filled in no particular
    // order, and the row order of an unsealed election is what the attacks must be seen to find.
    // A snapshot held elsewhere (an ANALYZE by autovacuum) makes VACUUM FULL keep the deleted rows: again until they are gone.
    await vi.waitFor(async () => {
      await c.query("VACUUM FULL votes");
      expect((await c.query("SELECT pg_relation_size('votes')::int AS n")).rows[0].n).toBeLessThanOrEqual(8192);
    }, { timeout: 30_000, interval: 100 });
    await c.query("VACUUM FULL tps_checkins");
    const truth = new Map<number, number>();
    const places: (number | null)[] = [...Array<null>(ONLINE).fill(null), ...[...LARGE, ...SMALL].flatMap((n, i) => Array<number>(n).fill(stations[i]))];
    const start = Date.now() - 2 * 86_400_000;
    const events = shuffled(places, random).flatMap((tpsId, i) => {
      const { voterId, accountId } = people[i];
      truth.set(voterId, choose(i));
      const at = start + Math.floor(random() * 2 * 86_400_000 - 30 * MINUTE);
      const ballot = { electionId: E, voterId, candidateId: truth.get(voterId)!, keyHash: castKeyHash(E, voterId, key()) };
      if (tpsId === null) return [{ at, run: () => castOnline(ballot) as Promise<unknown> }];
      let id = 0;
      const byOperator = (source: "OPERATOR_SCAN" | "OPERATOR_MANUAL") => async () => void (id = (await C.checkInByOperator({ electionId: E, tpsId, voterId, source }, OPERATOR)).checkin.id);
      const qrId = async () => (await query<{ id: number }>("SELECT id FROM tps_qr WHERE tps_id = $1 AND is_active", [tpsId])).rows[0].id;
      // The voter votes some minutes after the approval, so other voters' check-ins and votes come in between.
      const cast = { at: at + 5 * MINUTE + Math.floor(random() * 9 * MINUTE), run: () => castAtStation(ballot) as Promise<unknown> };
      if (i % 3 > 0) return [{ at: at + 4 * MINUTE, run: byOperator(i % 3 === 1 ? "OPERATOR_SCAN" : "OPERATOR_MANUAL") as () => Promise<unknown> }, cast];
      return [
        { at, run: async () => void (id = (await C.checkInByVoter({ electionId: E, tpsId, qrId: await qrId(), voterId }, { accountId, requestId: "s" })).checkin.id) },
        { at: at + 4 * MINUTE, run: () => C.approveCheckin({ id, electionId: E, tpsId }, OPERATOR) as Promise<unknown> },
        cast,
      ];
    });
    for (const e of events.sort((a, b) => a.at - b.at)) await withClock(new Date(e.at), e.run);
    return truth;
  }

  /** The voters of each leaf in every order the station flow leaves behind. */
  const ORDERS: Record<string, string> = {
    "vote time": "SELECT voter_id::int AS v FROM voter_status WHERE election_id = $1 AND has_voted ORDER BY voted_at",
    "check-in id": "SELECT voter_id::int AS v FROM tps_checkins WHERE election_id = $1 AND status = 'USED' ORDER BY id",
    "check-in row": "SELECT voter_id::int AS v FROM tps_checkins WHERE election_id = $1 AND status = 'USED' ORDER BY ctid",
    "approval time": "SELECT voter_id::int AS v FROM tps_checkins WHERE election_id = $1 AND status = 'USED' ORDER BY approved_at",
    "time of use": "SELECT voter_id::int AS v FROM tps_checkins WHERE election_id = $1 AND status = 'USED' ORDER BY used_at",
    "audit rows": "SELECT entity_id::int AS v FROM admin_audit_log WHERE entity_type = 'voter' AND metadata->>'election_id' = $1::text GROUP BY 1 ORDER BY max(id)",
  };
  const votersIn = async (order: string) => (await c.query(ORDERS[order], [E])).rows.map((r) => r.v as number);
  /** Ballots of each leaf in physical, id or token order, given to the leaf's voters in `order`. */
  async function pairing(order: string, column: "ctid" | "id" | "token_hash"): Promise<Guess> {
    const leafOf = new Map((await voted(c, E)).map((v) => [v.voter_id, v.leaf]));
    const ballots = (await c.query(`SELECT CASE WHEN channel = 'TPS' THEN 'TPS:' || tps_id ELSE 'ONLINE' END AS leaf, candidate_id::int AS k FROM votes WHERE election_id = $1 ORDER BY ${column}`, [E])).rows;
    const next = new Map<string, number[]>();
    for (const b of ballots) next.set(b.leaf, [...(next.get(b.leaf) ?? []), b.k]);
    const guess = new Map<number, number | null>();
    for (const v of await votersIn(order)) if (leafOf.has(v)) guess.set(v, next.get(leafOf.get(v)!)!.shift() ?? null);
    return guess;
  }

  beforeAll(async () => {
    await loadTargetSeed();
    c = await connect();
    await c.query("ALTER TABLE tps_checkins SET (autovacuum_enabled = false)"); // see the VACUUM in vote()
    const added = await query<{ id: number }>(
      `INSERT INTO tps (election_id, code, name, location, status, voting_date, open_time, close_time)
       SELECT 1, 'KECIL-' || i, 'TPS Kecil ' || i, 'Aula', 'ACTIVE', current_date, '07:00', '17:00' FROM generate_series(1, $1::int) i RETURNING id`,
      [SMALL.length],
    );
    stations = [1, 2, ...added.rows.map((r) => r.id)];
    await query("INSERT INTO tps_qr (tps_id, secret, is_active) SELECT t, 'secrecy-test-station-' || lpad(t::text, 12, '0'), true FROM unnest($1::bigint[]) t", [stations.slice(2)]);
    await query("UPDATE candidates SET status = 'PUBLISHED' WHERE election_id = 1");
    people = await enrolMany(VOTERS);
  });
  afterAll(() => c?.end());

  describe("three candidates", () => {
    let truth: Map<number, number>;
    let before: Set<string>;
    beforeAll(async () => {
      const random = seeded(31);
      truth = await vote(random, () => [1, 1, 1, 1, 2, 2, 2, 3, 3, 3][Math.floor(random() * 10)]);
      before = new Set((await c.query("SELECT id::text AS a, token_hash AS b FROM votes WHERE election_id = $1", [E])).rows.flatMap((r) => [r.a, r.b]));
    }, 240_000);
    const score = async (g: Guess, groups?: Record<string, string>) => scoreAttack(ballotsFrom(truth, await voted(c, E), groups), g, 3);

    test("before sealing: only the row order and the cast's own transaction link a vote, as for online votes", async () => {
      expect((await c.query("SELECT count(*)::int AS n FROM votes WHERE election_id = $1", [E])).rows[0].n).toBe(VOTERS);
      expect((await score(await orderJoin("ctid")(c, E))).conditional.accuracy).toBe(1); // the attacks see what is there
      expect((await score(await timestampJoin(c, E))).verdict).toBe("within");
      expect((await score(await rowLockJoin(c, E))).verdict).toBe("within");
      for (const column of ["id", "token_hash"] as const) for (const o of Object.keys(ORDERS)) expect([column, o, (await score(await pairing(o, column))).verdict]).toEqual([column, o, "within"]);
      const linked: string[] = [];
      for (const t of await voterSideTables(c)) {
        const shared = (await c.query(`SELECT count(*)::int AS n FROM "${t.table}" x JOIN votes v ON v.xmin::text = x.xmin::text WHERE v.election_id = $1`, [E])).rows[0].n;
        if (shared > 0) linked.push(t.table);
      }
      // The check-in is one of the cast's rows; its audit rows are of other transactions.
      expect(linked.sort()).toEqual(["election_voters", "tps_checkins", "voter_status"]);
      expect(await linkProbe(c, E)).toEqual([]);
    });

    test("after sealing: checks (a), (b), (c), and no station under five is published", async () => {
      expect((await closeVoting(E, { accountId: TARGET_SEED.accounts.ADMIN.id, requestId: "s" })).seal.state).toBe("sealed");
      const [r] = (
        await c.query(
          `SELECT count(*)::int AS n, count(DISTINCT xmin::text)::int AS transactions, count(DISTINCT cast_at)::int AS times,
                  bool_and(cast_at = date_trunc('day', cast_at AT TIME ZONE 'Asia/Jakarta') AT TIME ZONE 'Asia/Jakarta') AS midnight,
                  count(DISTINCT id)::int AS ids, bool_and(token_hash ~ '^sl_[0-9a-f]{32}$') AS fresh FROM votes WHERE election_id = $1`,
          [E],
        )
      ).rows;
      expect(r).toEqual({ n: VOTERS, transactions: 1, times: 1, midnight: true, ids: VOTERS, fresh: true });
      const after = (await c.query("SELECT id::text AS a, token_hash AS b FROM votes WHERE election_id = $1", [E])).rows.flatMap((x) => [x.a, x.b]);
      expect(after.filter((x) => before.has(x) || before.has(x.replace(/^sl_/, "bl_")))).toEqual([]);

      const groups = await storedGroups(E);
      expect(Object.keys(groups)).toHaveLength(stations.length + 1);
      for (const [i, n] of SMALL.entries()) expect([n, groups[`TPS:${stations[LARGE.length + i]}`]]).toEqual([n, "RESIDUAL"]);
      const sizes = new Map<string, number>();
      for (const v of await voted(c, E)) sizes.set(groups[v.leaf], (sizes.get(groups[v.leaf]) ?? 0) + 1);
      expect(Math.min(...sizes.values())).toBeGreaterThanOrEqual(5);
      const published = await api(null, "GET", `/elections/${E}/results`);
      expect(published.body.data).toMatchObject({ state: "PUBLISHED", total_votes: VOTERS });
      const tally = (k: number) => [...truth.values()].filter((x) => x === k).length;
      expect(published.body.data.candidates.map((x: { candidate_id: number; votes: number }) => [x.candidate_id, x.votes]).sort()).toEqual([1, 2, 3].map((k) => [k, tally(k)]));
    });

    test("after sealing: no attack beats the published results, and the link probe finds nothing", async () => {
      const groups = await storedGroups(E);
      const attacks: [string, Guess][] = [["timestamp", await timestampJoin(c, E)], ["row locks", await rowLockJoin(c, E)]];
      for (const o of Object.keys(ORDERS)) for (const column of ["ctid", "id", "token_hash"] as const) attacks.push([`${o} with ${column}`, await pairing(o, column)]);
      for (const t of await voterSideTables(c)) if (t.voterColumn) attacks.push([`transaction of ${t.table}`, await transactionJoin(t.table, t.voterColumn)(c, E)]);
      const failed: unknown[] = [];
      for (const [name, g] of attacks) {
        const s = await score(g, groups);
        if (s.verdict !== "within") failed.push({ name, ...s });
      }
      expect(failed).toEqual([]);
      expect(await linkProbe(c, E)).toEqual([]);
    });
  });

  test("check (d): with a candidate per voter, the sealed row order follows none of the orders of the check-ins", { timeout: 240_000 }, async () => {
    const own = (
      await query<{ id: number }>("INSERT INTO candidates (election_id, number, name, status) SELECT 1, 100 + i, 'Calon ' || i, 'PUBLISHED' FROM generate_series(1, $1::int) i RETURNING id", [VOTERS])
    ).rows.map((r) => r.id);
    // resetVotes undoes the first seal.
    const truth = await vote(seeded(32), (i) => own[i]);
    const correlations = async () => {
      const place = new Map((await c.query("SELECT candidate_id::int AS k, row_number() OVER (ORDER BY ctid)::int AS at FROM votes WHERE election_id = $1", [E])).rows.map((r) => [r.k as number, r.at as number]));
      const leafOf = new Map((await voted(c, E)).map((v) => [v.voter_id, v.leaf]));
      const out: { order: string; tps: number; limit: number; rho: number }[] = [];
      for (const order of Object.keys(ORDERS)) {
        const all = await votersIn(order);
        for (const tps of stations.slice(0, LARGE.length)) {
          const mine = all.filter((v) => leafOf.get(v) === `TPS:${tps}`);
          out.push({ order, tps, limit: 3 / Math.sqrt(mine.length), rho: Math.abs(spearman(mine.map((v) => place.get(truth.get(v)!)!), mine.map((_v, i) => i))) });
        }
      }
      return out;
    };
    expect((await correlations()).filter((x) => x.rho <= 0.9)).toEqual([]); // unsealed, every order gives the votes away
    await closeVoting(E, { accountId: TARGET_SEED.accounts.ADMIN.id, requestId: "s" });
    expect((await correlations()).filter((x) => x.rho > x.limit)).toEqual([]);
  });
});
