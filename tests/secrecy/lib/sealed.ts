/**
 * The exact checks (a), (b), (c) of a sealed election (plan "How secrecy is measured", layer 1), shared by
 * tests/secrecy/sealed-data.test.ts and `pnpm rehearsal:verify`.
 */
import type { Client } from "pg";

/** One transaction, one time (a midnight in Jakarta), new ids and tokens for every ballot, as many as voters who voted. */
export async function sealedFacts(c: Client, electionId: number) {
  const [r] = (
    await c.query(
      `SELECT count(*)::int AS n, count(DISTINCT xmin::text)::int AS transactions, count(DISTINCT cast_at)::int AS times,
              bool_and(cast_at = date_trunc('day', cast_at AT TIME ZONE 'Asia/Jakarta') AT TIME ZONE 'Asia/Jakarta') AS midnight,
              count(DISTINCT id)::int AS ids, bool_and(token_hash ~ '^sl_[0-9a-f]{32}$') AS fresh,
              (SELECT count(*)::int FROM voter_status WHERE election_id = $1 AND has_voted) AS voted
         FROM votes WHERE election_id = $1`,
      [electionId],
    )
  ).rows;
  return r as { n: number; transactions: number; times: number; midnight: boolean; ids: number; fresh: boolean; voted: number };
}
/** What `sealedFacts` must be. */
export const expectedFacts = (voted: number) => ({ n: voted, transactions: 1, times: 1, midnight: true, ids: voted, fresh: true, voted });

/** Ids and tokens of the ballots of one election, or of all. */
export async function ballotIdentities(c: Client, electionId: number | null = null): Promise<string[]> {
  return (await c.query("SELECT id::text AS a, token_hash AS b FROM votes WHERE $1::bigint IS NULL OR election_id = $1", [electionId])).rows.flatMap((r) => [r.a, r.b]);
}

/** Identities of today's ballots that existed before the seal, with either prefix. Must be none. */
export async function survivors(c: Client, electionId: number, before: ReadonlySet<string>): Promise<string[]> {
  return (await ballotIdentities(c, electionId)).filter((x) => before.has(x) || before.has(x.replace(/^sl_/, "bl_")));
}
