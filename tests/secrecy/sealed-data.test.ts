/**
 * Attacks on the stored data after sealing (plan "How secrecy is measured", step 23): the four exact checks for every
 * sealed election, the statistical attacks of the unsealed suite, and planted leaks that both must see. Docker only.
 *
 * Election 1 is the scripted one of stored-data.test.ts. In the second one every voter chose a candidate of their own,
 * so the ballot of each voter is known and check (d) compares the exact orders.
 *
 * The seal is really random, so a limit of three standard errors is passed by chance now and then: a correlation exceeds
 * 3/sqrt(n) in about 0.3 % of the seals, an order attack its limit in about 0.1 %. Such a failure is therefore repeated
 * once, on a fresh election with a seal of its own, and counts only if that fails too; a leak fails both. The limits
 * are never widened, and nothing whose result does not depend on chance is repeated.
 */
process.env.DB_POOL_MAX = "12";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { TARGET_SEED } from "../contract/seed/target";
import { connect, testDb } from "../integration/support/db";
import { addVotes, makeElection, storedGroups, tamper, type MadeElection } from "../integration/support/results";
import { loadTargetSeed } from "../integration/support/seed";
import { resetVotes } from "../integration/support/voting";
import { ballotsFrom, linkProbe, orderJoin, rowLockJoin, timestampJoin, transactionJoin, voted, voterSideTables } from "./lib/attacks";
import { scoreAttack, seeded, shuffled, spearman, type Ballot, type Guess } from "./lib/score";
import { CANDIDATES, ELECTION, scriptedElection, VOTERS } from "./lib/scripted";

const { query } = await import("@/server/db");
const { closeVoting } = await import("@/server/election/admin");
const { sealByAdmin } = await import("@/server/results/seal");

const actor = { accountId: TARGET_SEED.accounts.ADMIN.id, requestId: "sealed-data-test" };
const SIXTHS = Array.from({ length: 6 }, (_, i): [number, number] => [i / 6, (i + 1) / 6]);

describe.skipIf(testDb().engine === "pglite")("stored data after sealing (Docker)", () => {
  let c: Client;
  let truth: Map<number, number>;
  let exact: MadeElection;
  let ballots: Ballot[];
  /** Ids and ballot tokens of every vote before any seal. */
  let before: Set<string>;

  beforeAll(async () => {
    await loadTargetSeed();
    await resetVotes();
    await query("UPDATE candidates SET status = 'PUBLISHED' WHERE election_id = $1", [ELECTION]);
    c = await connect();
    truth = await scriptedElection();
    exact = await oneCandidateEach();
    before = new Set((await c.query("SELECT id::text AS a, token_hash AS b FROM votes")).rows.flatMap((r) => [r.a, r.b]));
    expect(before.size).toBe(2 * (VOTERS + 500 + 3)); // and the three of the seed's election 6
    // The attacker's first look, before the seal, sees everything.
    expect(scoreAttack(ballotsFrom(truth, await voted(c, ELECTION)), await orderJoin("ctid")(c, ELECTION), CANDIDATES).conditional.accuracy).toBe(1);

    expect((await closeVoting(ELECTION, actor)).seal.state).toBe("sealed");
    expect((await sealByAdmin(exact.id, actor)).state).toBe("sealed");
    ballots = ballotsFrom(truth, await voted(c, ELECTION), await storedGroups(ELECTION));
  }, 240_000);
  afterAll(() => c?.end());

  /** 500 voters, each with a candidate of their own: 300 online, 120 and 80 at two stations. */
  function oneCandidateEach(): Promise<MadeElection> {
    const own = (from: number, n: number) => Array.from({ length: from + n }, (_, i) => (i < from ? 0 : 1));
    return makeElection({ online: own(0, 300), stations: [own(300, 120), own(420, 80)] });
  }

  /** As many voters and the same shares as the scripted election, in a random order of voting. */
  async function freshElection(): Promise<MadeElection> {
    const e = await makeElection({ online: [0, 0, 0], stations: [[0, 0, 0], [0, 0, 0]] });
    const cells = Array.from({ length: VOTERS }, (_, i) => ({
      tpsId: i % 5 === 0 ? e.stations[(i / 5) % 2] : null,
      counts: i % 10 < 4 ? [1, 0, 0] : i % 10 < 7 ? [0, 1, 0] : [0, 0, 1],
    }));
    return { ...e, truth: await addVotes(e.id, e.candidates, shuffled(cells, Math.random)) };
  }

  /** Check (d): per leaf, the votes n and the correlation of the ballots' physical order with the voting order. */
  async function orderCorrelation(e: MadeElection): Promise<Record<string, { n: number; rho: number; passes: boolean }>> {
    const place = new Map((await c.query("SELECT candidate_id::int AS k, row_number() OVER (ORDER BY ctid)::int AS at FROM votes WHERE election_id = $1", [e.id])).rows.map((r) => [r.k as number, r.at as number]));
    const voters = await voted(c, e.id);
    const out: Record<string, { n: number; rho: number; passes: boolean }> = {};
    for (const leaf of new Set(voters.map((v) => v.leaf))) {
      const own = voters.filter((v) => v.leaf === leaf);
      const rho = spearman(own.map((v) => place.get(e.truth.get(v.voter_id)!)!), own.map((v) => v.voted_at.getTime()));
      out[leaf] = { n: own.length, rho, passes: Math.abs(rho) <= 3 / Math.sqrt(own.length) };
    }
    return out;
  }

  test("exact checks (a), (b), (c) and the voter-side turnout for every sealed election", async () => {
    const sealed = (await c.query("SELECT id::int FROM elections WHERE sealed_at IS NOT NULL ORDER BY id")).rows.map((r) => r.id);
    expect(sealed).toEqual([ELECTION, exact.id]);
    for (const id of sealed) {
      const [r] = (
        await c.query(
          `SELECT count(*)::int AS n, count(DISTINCT xmin::text)::int AS transactions, count(DISTINCT cast_at)::int AS times,
                  bool_and(cast_at = date_trunc('day', cast_at AT TIME ZONE 'Asia/Jakarta') AT TIME ZONE 'Asia/Jakarta') AS midnight,
                  count(DISTINCT id)::int AS ids, bool_and(token_hash ~ '^sl_[0-9a-f]{32}$') AS fresh,
                  (SELECT count(*)::int FROM voter_status WHERE election_id = $1 AND has_voted) AS voted
             FROM votes WHERE election_id = $1`,
          [id],
        )
      ).rows;
      expect(r).toEqual({ n: r.voted, transactions: 1, times: 1, midnight: true, ids: r.n, fresh: true, voted: r.voted });
      const after = (await c.query("SELECT id::text AS a, token_hash AS b FROM votes WHERE election_id = $1", [id])).rows.flatMap((x) => [x.a, x.b]);
      expect(after.filter((x) => before.has(x) || before.has(x.replace(/^sl_/, "bl_")))).toEqual([]);
    }
  });

  test("exact check (d): the physical order says nothing about the voting order, at any channel or station", async () => {
    const beyond = async (e: MadeElection) => {
      const r = await orderCorrelation(e);
      expect(Object.values(r).map((x) => x.n)).toEqual(expect.arrayContaining([300, 120, 80]));
      return Object.entries(r).filter(([, x]) => !x.passes);
    };
    if ((await beyond(exact)).length === 0) return;
    const again = await oneCandidateEach();
    expect((await sealByAdmin(again.id, actor)).state).toBe("sealed");
    expect(await beyond(again)).toEqual([]);
  });

  test("the overall tally equals the ground truth", async () => {
    const stored = (await c.query("SELECT candidate_id::int AS k, count(*)::int AS n FROM votes WHERE election_id = $1 GROUP BY 1 ORDER BY 1", [ELECTION])).rows;
    expect(stored).toEqual([1, 2, 3].map((k) => ({ k, n: [...truth.values()].filter((x) => x === k).length })));
    expect((await c.query("SELECT count(*)::int AS n FROM votes WHERE election_id = $1 AND candidate_id = ANY($2::bigint[])", [exact.id, [...exact.truth.values()]])).rows[0].n).toBe(500);
  });

  /** Attacks on the order of the ballots: after a seal their result is chance. */
  const orderAttacks = async (id: number): Promise<[string, Guess][]> => {
    const out: [string, Guess][] = [];
    for (const column of ["ctid", "id", "token_hash"] as const) out.push([`${column} order`, await orderJoin(column)(c, id)]);
    for (const w of SIXTHS) out.push([`ctid order, voters from ${w[0].toFixed(2)}`, await orderJoin("ctid", w)(c, id)]);
    return out;
  };
  const otherAttacks = async (id: number): Promise<[string, Guess][]> => {
    const out: [string, Guess][] = [
      ["timestamp", await timestampJoin(c, id)],
      ["row locks", await rowLockJoin(c, id)],
    ];
    for (const t of await voterSideTables(c)) if (t.voterColumn) out.push([`transaction of ${t.table}`, await transactionJoin(t.table, t.voterColumn)(c, id)]);
    return out;
  };
  const beating = (attacks: [string, Guess][], of: Ballot[]) => attacks.map(([name, g]) => ({ name, ...scoreAttack(of, g, CANDIDATES) })).filter((s) => s.verdict !== "within");

  test("no attack beats the published results", async () => {
    const [byOrder, others] = [await orderAttacks(ELECTION), await otherAttacks(ELECTION)];
    expect([byOrder.length, others.length >= 6]).toEqual([9, true]);
    expect(beating(others, ballots)).toEqual([]);
    if (beating(byOrder, ballots).length > 0) {
      const again = await freshElection();
      expect((await sealByAdmin(again.id, actor)).state).toBe("sealed");
      expect(beating(await orderAttacks(again.id), ballotsFrom(again.truth, await voted(c, again.id), await storedGroups(again.id)))).toEqual([]);
    }
    // Nothing on the voter side was written by the transaction of the seal but its own audit rows.
    for (const t of await voterSideTables(c)) {
      const shared = (await c.query(`SELECT count(*)::int AS n FROM "${t.table}" x WHERE x.xmin::text IN (SELECT xmin::text FROM votes WHERE election_id = $1)`, [ELECTION])).rows[0].n;
      expect([t.table, shared]).toEqual([t.table, 0]);
    }
  });

  test("the fresh election of a repeat is one the attacks succeed on before its seal", async () => {
    const e = await freshElection();
    const of = async () => ballotsFrom(e.truth, await voted(c, e.id));
    expect(e.truth.size).toBe(VOTERS);
    expect(beating(await orderAttacks(e.id), await of()).map((s) => s.name)).toEqual(expect.arrayContaining(["ctid order", "ctid order, voters from 0.00"]));
  });

  test("the link probe finds nothing", async () => {
    expect(await linkProbe(c, ELECTION)).toEqual([]);
    expect(await linkProbe(c, exact.id)).toEqual([]);
  });

  describe("a planted leak is seen: a sixth of the votes left in voting order", () => {
    const random = seeded(23);
    /** Writes the votes of each leaf again: the first part of its voters in voting order, the others shuffled. */
    async function plant(id: number, choice: ReadonlyMap<number, number>, leakPart: number) {
      const voters = await voted(c, id);
      const rows = [...new Set(voters.map((v) => v.leaf))].flatMap((leaf) => {
        const own = voters.filter((v) => v.leaf === leaf);
        const cut = Math.round(own.length * leakPart);
        return [...own.slice(0, cut), ...shuffled(own.slice(cut), random)].map((v) => ({ k: choice.get(v.voter_id)!, tps: leaf === "ONLINE" ? null : Number(leaf.slice(4)) }));
      });
      await tamper(
        "votes",
        `WITH day AS MATERIALIZED (SELECT min(cast_at) AS at FROM votes WHERE election_id = $1), gone AS (DELETE FROM votes WHERE election_id = $1)
         INSERT INTO votes (election_id, candidate_id, token_hash, channel, tps_id, cast_at)
         SELECT $1, k, 'sl_' || replace(gen_random_uuid()::text, '-', ''), (CASE WHEN t IS NULL THEN 'ONLINE' ELSE 'TPS' END)::vote_channel, t, day.at
           FROM day, unnest($2::bigint[], $3::bigint[]) WITH ORDINALITY AS u(k, t, i) ORDER BY i`,
        [id, rows.map((r) => r.k), rows.map((r) => r.tps)],
      );
    }

    test("by check (d) at every leaf", async () => {
      await plant(exact.id, exact.truth, 0);
      expect(Object.values(await orderCorrelation(exact)).every((x) => x.passes)).toBe(true); // the control: same writes, no leak
      await plant(exact.id, exact.truth, 1 / 6);
      const r = await orderCorrelation(exact);
      expect(Object.entries(r).filter(([, x]) => x.passes)).toEqual([]);
    });

    test("by the conditional scoring, which names the leaking voters", async () => {
      await plant(ELECTION, truth, 1 / 6);
      const scores = new Map((await orderAttacks(ELECTION)).map(([name, g]) => [name, scoreAttack(ballots, g, CANDIDATES)]));
      const leak = scores.get("ctid order, voters from 0.00")!;
      expect(leak.conditional).toMatchObject({ accuracy: 1, passes: false });
      expect(leak.verdict).toBe("exceeds");
    });
  });
});
