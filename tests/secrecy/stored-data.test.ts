/**
 * Attacks on the stored data of an unsealed election (plan step 22; step 23 repeats them after sealing).
 * Docker only: they read transaction ids and physical row order, which need a real server with real concurrency.
 *
 * The election is scripted: 600 voters, 480 online through the real online cast and 120 at two stations through the
 * same `recordVote` the station endpoint uses (step 31), three candidates with shares 40/30/30 (lib/score.ts says
 * why the last two are equal), over the five days the seeded window has been open.
 */
process.env.DB_POOL_MAX = "12";
process.env.DB_ACQUIRE_TIMEOUT_MS = "20000";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { connect, testDb } from "../integration/support/db";
import { gate } from "../integration/support/concurrency";
import { loadTargetSeed } from "../integration/support/seed";
import { key, resetVotes } from "../integration/support/voting";
import { ballotsFrom, linkProbe, rowLockJoin, rowOrderJoin, SHARED_DIMENSIONS, timestampJoin, transactionJoin, voteColumns, voted, voterSideTables } from "./lib/attacks";
import { scoreAttack, type Ballot } from "./lib/score";
import { ELECTION as E, CANDIDATES as K, scriptedElection, VOTERS as N } from "./lib/scripted";

const { query, withTx } = await import("@/server/db");
const { castOnlineInTx } = await import("@/server/voting/cast");
const { castKeyHash } = await import("@/server/voting/http");


describe.skipIf(testDb().engine === "pglite")("stored data before sealing (Docker)", () => {
  let c: Client;
  let ballots: Ballot[];
  let truth: Map<number, number>;

  const online = (voterId: number, candidateId: number) => ({ electionId: E, voterId, candidateId, keyHash: castKeyHash(E, voterId, key()) });

  beforeAll(async () => {
    await loadTargetSeed();
    await resetVotes();
    await query("UPDATE candidates SET status = 'PUBLISHED' WHERE election_id = $1", [E]);
    c = await connect();
    truth = await scriptedElection();
    await query("INSERT INTO admin_audit_log (action, entity_type, entity_id, metadata) VALUES ('voting.online_cast.server_error', 'request', NULL, '{\"status\": 500}')");
    ballots = ballotsFrom(truth, await voted(c, E));
  }, 180_000);
  afterAll(() => c?.end());

  test("the scripted election is complete, and the tally is the ground truth", async () => {
    expect(ballots).toHaveLength(N);
    const stored = (await c.query("SELECT candidate_id::int AS k, count(*)::int AS n FROM votes WHERE election_id = $1 GROUP BY 1 ORDER BY 1", [E])).rows;
    expect(stored).toEqual([1, 2, 3].map((k) => ({ k, n: [...truth.values()].filter((x) => x === k).length })));
  });

  test("row order on votes succeeds: only the seal removes it", async () => {
    const s = scoreAttack(ballots, await rowOrderJoin(c, E), K);
    expect(s.conditional.accuracy).toBe(1);
    expect(s.verdict).toBe("exceeds");
  });

  test("transaction id succeeds through the rows the cast itself writes, and through no other voter-side table", async () => {
    const tables = await voterSideTables(c);
    expect(tables.map((t) => t.table)).toEqual(
      expect.arrayContaining(["voters", "voter_status", "election_voters", "tps_checkins", "voter_tps_qr", "user_accounts", "user_sessions", "account_tokens", "auth_throttle", "admin_audit_log"]),
    );
    const linked: string[] = [];
    for (const t of tables) {
      const shared = await c.query(`SELECT count(*)::int AS n FROM "${t.table}" x JOIN votes v ON v.xmin::text = x.xmin::text WHERE v.election_id = $1`, [E]);
      if (shared.rows[0].n > 0) linked.push(t.table);
      if (t.voterColumn) {
        const s = scoreAttack(ballots, await transactionJoin(t.table, t.voterColumn)(c, E), K);
        expect([t.table, s.verdict]).toEqual([t.table, shared.rows[0].n === 0 ? "within" : "exceeds"]);
      }
    }
    expect(linked).toEqual(["election_voters", "tps_checkins", "voter_status"]);
  });

  test("the timestamp says no more than the published results", async () => {
    const s = scoreAttack(ballots, await timestampJoin(c, E), K);
    expect(s.verdict).toBe("within");
    expect((await c.query("SELECT count(DISTINCT cast_at)::int AS n FROM votes WHERE election_id = $1", [E])).rows[0].n).toBeLessThanOrEqual(6);
  });

  test("the link probe finds nothing; the columns of votes are the ones it knows", async () => {
    expect((await voteColumns(c)).sort()).toEqual(["cast_at", "id", "token_hash", ...SHARED_DIMENSIONS].sort());
    expect(await linkProbe(c, E)).toEqual([]);
  });

  test("the link probe sees a planted link: a ballot id in an audit row, a ballot's timestamp on a voter", async () => {
    const [v] = (await c.query("SELECT token_hash, cast_at FROM votes WHERE election_id = $1 LIMIT 1", [E])).rows;
    await c.query("BEGIN");
    try {
      await c.query("INSERT INTO admin_audit_log (action, entity_type, metadata) VALUES ('x', 'x', jsonb_build_object('ref', $1::text))", [v.token_hash.slice(3)]);
      await c.query("UPDATE voter_status SET voted_at = $1 WHERE id = (SELECT min(id) FROM voter_status WHERE election_id = $2 AND has_voted)", [v.cast_at, E]);
      expect((await linkProbe(c, E)).map((l) => `${l.column} ${l.table}.${l.voterColumn}`).sort()).toEqual(["cast_at voter_status.voted_at", "token_hash admin_audit_log.metadata"]);
    } finally {
      await c.query("ROLLBACK");
    }
  });

  describe("row locks on the candidates", () => {
    /** `n` casts for candidates 1, 2, 3, 1, ... whose transactions are all open at once. */
    const together = async (voters: number[], cast: (tx: Parameters<Parameters<typeof withTx>[0]>[0], voterId: number, candidateId: number) => Promise<unknown>) => {
      const release = gate();
      const ready = voters.map(() => gate());
      const all = voters.map((voterId, i) =>
        withTx(async (tx) => {
          await cast(tx, voterId, 1 + (i % 3));
          ready[i].open();
          await release.opened;
        }),
      );
      const failed = Promise.all(all); // a cast that fails before its gate must fail the test, not hang it
      await Promise.race([Promise.all(ready.map((g) => g.opened)), failed]);
      release.open();
      await failed;
    };

    test("one after another, every cast leaves the same mark on every candidate", async () => {
      const marks = (await c.query("SELECT DISTINCT xmax::text AS x FROM candidates WHERE election_id = $1", [E])).rows;
      expect(marks).toHaveLength(1);
      expect(Number(marks[0].x)).toBeGreaterThan(0);
      expect((await rowLockJoin(c, E)).size).toBe(0);
    });

    test("together, too; without the lock on all candidates the attack names each voter's choice", async () => {
      const extra = (await query<{ voter_id: number }>("SELECT voter_id FROM voter_status WHERE election_id = $1 AND NOT has_voted ORDER BY voter_id", [E])).rows.map((r) => r.voter_id);
      expect(extra.length).toBeGreaterThanOrEqual(4);

      await together(extra.slice(0, 3), (tx, voterId, candidateId) => castOnlineInTx(tx, online(voterId, candidateId)));
      const members = await c.query(
        "SELECT k.id::int, (SELECT array_agg(m.xid::text ORDER BY m.xid::text) FROM pg_get_multixact_members(k.xmax) m) AS xids FROM candidates k WHERE election_id = $1 ORDER BY id",
        [E],
      );
      expect(members.rows[0].xids).toHaveLength(3);
      expect(new Set(members.rows.map((r) => r.xids.join())).size).toBe(1);
      expect((await rowLockJoin(c, E)).size).toBe(0);

      // Control: the same writes, with only the lock that the foreign key takes by itself.
      const again = extra.slice(0, 3);
      await query("UPDATE election_voters SET voted_at = NULL WHERE election_id = $1 AND voter_id = ANY($2::bigint[])", [E, again]);
      await together(again, async (tx, voterId, candidateId) => {
        await tx.query("INSERT INTO votes (election_id, candidate_id, token_hash, channel, cast_at) VALUES ($1, $2, 'bl_' || md5(random()::text), 'ONLINE', (SELECT max(cast_at) FROM votes))", [E, candidateId]);
        await tx.query("UPDATE election_voters SET voted_at = now() WHERE election_id = $1 AND voter_id = $2", [E, voterId]);
      });
      expect(await rowLockJoin(c, E)).toEqual(new Map(again.map((v, i) => [v, 1 + (i % 3)])));
    });
  });
});
