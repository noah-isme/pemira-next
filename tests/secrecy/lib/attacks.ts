/**
 * Attacks on the stored data by someone with full SQL access (plan "Vote secrecy", Verification). Each returns a
 * guess per voter of one election; tests/secrecy/lib/score.ts says whether it knows more than the published results.
 *
 * The voter-side tables come from the catalog (tests/schema/catalog.ts: every table with a column that identifies
 * a voter or an account, directly or through foreign keys), so a table added later is attacked without an edit here.
 */
import type { Client } from "pg";
import type { Db } from "../../schema/helpers";
import { columns, identifyingColumns } from "../../schema/catalog";
import type { Ballot } from "./score";

/** The columns of `votes` that say what is published anyway. Everything else must be unlinkable. */
export const SHARED_DIMENSIONS = ["election_id", "channel", "tps_id", "candidate_id"];

const asDb = (c: Client) => ({ query: async (sql: string, params: unknown[] = []) => (await c.query(sql, params)).rows }) as unknown as Db;
const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

export async function voteColumns(c: Client): Promise<string[]> {
  return (await columns(asDb(c))).filter((x) => x.table === "votes").map((x) => x.column);
}

/** Voter-side tables with their columns and, where there is one, the column that names the voter. */
export async function voterSideTables(c: Client): Promise<{ table: string; columns: string[]; textual: Set<string>; voterColumn: string | null }[]> {
  const marked = (await identifyingColumns(asDb(c))).voter;
  const cols = await columns(asDb(c));
  return [...marked.keys()]
    .filter((t) => t !== "votes")
    .sort()
    .map((table) => {
      const own = cols.filter((x) => x.table === table).map((x) => x.column);
      const textual = new Set(cols.filter((x) => x.table === table && /^(text|character|json|inet)|\[\]$/.test(x.type)).map((x) => x.column));
      return { table, columns: own, textual, voterColumn: own.includes("voter_id") ? "voter_id" : table === "voters" ? "id" : null };
    });
}

type VoterRow = { voter_id: number; leaf: string; voted_at: Date };
const LEAF = (a: string, method: string) => `CASE WHEN ${a}.${method}::text = 'TPS' THEN 'TPS:' || ${a}.tps_id ELSE 'ONLINE' END`;

export async function voted(c: Client, electionId: number): Promise<VoterRow[]> {
  return (
    await c.query(`SELECT voter_id::int, ${LEAF("s", "voting_method")} AS leaf, voted_at FROM voter_status s WHERE election_id = $1 AND has_voted ORDER BY voted_at, id`, [electionId])
  ).rows;
}

type Attack = (c: Client, electionId: number) => Promise<Map<number, number | null>>;

/**
 * Pair the ballots of each leaf, in the order of a column of `votes`, with its voters in the order they voted.
 * `window` [from, to) names only the voters in that part of each leaf: a leak in a part of the rows is then not
 * diluted by the rest.
 */
export const orderJoin =
  (column: "ctid" | "id" | "token_hash", window: [number, number] = [0, 1]): Attack =>
  async (c, e) => {
    const ballots = (await c.query(`SELECT ${LEAF("v", "channel")} AS leaf, candidate_id::int FROM votes v WHERE election_id = $1 ORDER BY v.${column}`, [e])).rows;
    const guess = new Map<number, number | null>();
    const voters = await voted(c, e);
    for (const leaf of new Set(voters.map((v) => v.leaf))) {
      const [b, v] = [ballots.filter((x) => x.leaf === leaf), voters.filter((x) => x.leaf === leaf)];
      const [from, to] = window.map((w) => Math.round(w * v.length));
      for (let i = from; i < to; i++) guess.set(v[i].voter_id, b[i]?.candidate_id ?? null);
    }
    return guess;
  };

/** The physical order: what an unsealed election leaks. */
export const rowOrderJoin: Attack = orderJoin("ctid");

/** `table`'s rows that name a voter, joined to the ballots written by the same transaction. */
export const transactionJoin =
  (table: string, voterColumn: string): Attack =>
  async (c, e) => {
    const r = await c.query(
      `SELECT x.${ident(voterColumn)}::int AS voter_id, min(v.candidate_id)::int AS candidate_id
         FROM ${ident(table)} x JOIN votes v ON v.xmin::text = x.xmin::text WHERE v.election_id = $1 GROUP BY 1 HAVING count(DISTINCT v.candidate_id) = 1`,
      [e],
    );
    return new Map(r.rows.map((x) => [x.voter_id, x.candidate_id]));
  };

/** The most popular candidate among the ballots of the voter's leaf and day: all that `cast_at` can say. */
export const timestampJoin: Attack = async (c, e) => {
  const r = await c.query(
    `WITH day AS (SELECT ${LEAF("v", "channel")} AS leaf, cast_at, candidate_id::int, count(*) AS n FROM votes v WHERE election_id = $1 GROUP BY 1, 2, 3),
          top AS (SELECT DISTINCT ON (leaf, cast_at) leaf, cast_at, candidate_id FROM day ORDER BY leaf, cast_at, n DESC, candidate_id)
     SELECT s.voter_id::int, t.candidate_id FROM (SELECT *, ${LEAF("voter_status", "voting_method")} AS leaf FROM voter_status WHERE election_id = $1 AND has_voted) s
       JOIN LATERAL (SELECT candidate_id FROM top WHERE top.leaf = s.leaf AND top.cast_at <= s.voted_at ORDER BY top.cast_at DESC LIMIT 1) t ON true`,
    [e],
  );
  return new Map(r.rows.map((x) => [x.voter_id, x.candidate_id]));
};

/**
 * Row locks. A lock leaves the locker's transaction id in the row (`xmax`, or a multixact, whose members
 * `pg_get_multixact_members` lists), so a lock on the chosen candidate alone would say who chose it. Guesses the
 * candidate only when a voter's transaction marked some candidates and not others.
 */
export const rowLockJoin: Attack = async (c, e) => {
  const candidates = (await c.query("SELECT id::int, xmax::text AS xmax FROM candidates WHERE election_id = $1", [e])).rows as { id: number; xmax: string }[];
  const lockers = new Map<number, Set<string>>();
  for (const x of candidates) {
    // SQL does not say whether xmax is a transaction or a multixact, so try both; an id that is no multixact is an error.
    const members = Number(x.xmax) > 0 ? await c.query("SELECT xid::text AS xid FROM pg_get_multixact_members($1::text::xid)", [x.xmax]).catch(() => ({ rows: [] })) : { rows: [] };
    lockers.set(x.id, new Set([x.xmax, ...members.rows.map((m: { xid: string }) => m.xid)]));
  }
  const guess = new Map<number, number | null>();
  for (const v of (await c.query("SELECT voter_id::int, xmin::text AS tx FROM election_voters WHERE election_id = $1 AND voted_at IS NOT NULL", [e])).rows) {
    const marked = candidates.filter((x) => lockers.get(x.id)!.has(v.tx));
    if (marked.length > 0 && marked.length < candidates.length) guess.set(v.voter_id, marked[0].id);
  }
  return guess;
};

export type Link = { column: string; table: string; voterColumn: string; value: string; rows: number };

/**
 * The link probe: every value of every column of `votes` outside the shared dimensions that occurs in at least one
 * but fewer than five rows of a voter-side column of the same election (of the whole table where it has no
 * election). Text and JSON columns also match when they merely contain a ballot's id, with or without its prefix.
 */
export async function linkProbe(c: Client, electionId: number): Promise<Link[]> {
  const probed = (await voteColumns(c)).filter((x) => !SHARED_DIMENSIONS.includes(x));
  const out: Link[] = [];
  for (const t of await voterSideTables(c)) {
    const where = t.columns.includes("election_id") ? "x.election_id = $1" : "$1::bigint IS NOT NULL";
    for (const col of t.columns) {
      for (const v of probed) {
        const ballots = `(SELECT DISTINCT ${ident(v)}::text AS value FROM votes WHERE election_id = $1) b`;
        const cell = `x.${ident(col)}::text`;
        const matches = [`${cell} = b.value`];
        if (t.textual.has(col)) matches.push(`length(b.value) >= 32 AND ${cell} <> b.value AND strpos(${cell}, regexp_replace(b.value, '^(bl|sl)_', '')) > 0`);
        for (const on of matches) {
          const r = await c.query(`SELECT b.value, count(*)::int AS n FROM ${ballots} JOIN ${ident(t.table)} x ON ${on} WHERE ${where} GROUP BY 1 HAVING count(*) < 5`, [electionId]);
          for (const m of r.rows) out.push({ column: v, table: t.table, voterColumn: col, value: m.value, rows: m.n });
        }
      }
    }
  }
  return out;
}

/** `groups`: leaf to published group; without it (before sealing) every leaf is its own. */
export const ballotsFrom = (truth: ReadonlyMap<number, number>, voters: readonly VoterRow[], groups: Readonly<Record<string, string>> = {}): Ballot[] =>
  voters.map((v) => ({ voter: v.voter_id, group: groups[v.leaf] ?? v.leaf, candidate: truth.get(v.voter_id)! }));
