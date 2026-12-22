import "server-only";
import { PUBLIC_STATUSES } from "../candidate/public";
import { query } from "../db";
import { compareLeafKeys, MIN_GROUP_VOTES, RESIDUAL, type Channel } from "./groups";

/**
 * The publication function (plan "Publication function and small-group suppression"): the only source of a
 * per-candidate number in any answer or export. It reads the groups the seal stored and adds up the votes inside
 * them; it never decides a grouping. Every vector it returns is a whole stored group or a union of stored groups, so
 * no subtraction of published numbers gives the votes of a group under five.
 */
export type CandidateVotes = { candidate_id: number; votes: number };
export type PublishedLeaf = { channel: Channel; tps_id: number | null; tps_code: string | null; tps_name: string | null };
export type PublishedGroup = { key: string; leaves: PublishedLeaf[]; total_votes: number; candidates: CandidateVotes[] };

export type Publication =
  | { state: "UNSEALED" }
  /** The stored groups are missing or do not fit the votes: nothing is published and admins are alerted. */
  | { state: "UNAVAILABLE"; sealedAt: Date }
  /** Fewer than five votes in the whole election. */
  | { state: "WITHHELD"; sealedAt: Date; totalVotes: number }
  | {
      state: "PUBLISHED";
      sealedAt: Date;
      totalVotes: number;
      candidates: { id: number; number: number; name: string }[];
      overall: CandidateVotes[];
      groups: PublishedGroup[];
      /** Only when no group mixes the channels; null otherwise. */
      channels: { channel: Channel; total_votes: number; candidates: CandidateVotes[] }[] | null;
    };

const groupOrder = (g: PublishedGroup) => (g.key === RESIDUAL ? 1 : 0);

export async function readPublication(electionId: number): Promise<Publication> {
  const sealedAt = (await query<{ sealed_at: Date | null }>("SELECT sealed_at FROM elections WHERE id = $1", [electionId])).rows[0]?.sealed_at;
  if (!sealedAt) return { state: "UNSEALED" };

  // From here on nothing changes any more: the triggers refuse it. So separate statements see one state.
  const leaves = (
    await query<PublishedLeaf & { group_key: string }>(
      `SELECT g.group_key, g.channel::text AS channel, g.tps_id, t.code AS tps_code, t.name AS tps_name
         FROM published_groups g LEFT JOIN tps t ON t.id = g.tps_id WHERE g.election_id = $1`,
      [electionId],
    )
  ).rows;
  const counted = (
    await query<{ group_key: string | null; candidate_id: number; votes: number }>(
      `SELECT g.group_key, v.candidate_id, count(*) AS votes
         FROM votes v LEFT JOIN published_groups g ON g.election_id = v.election_id AND g.channel = v.channel AND g.tps_id IS NOT DISTINCT FROM v.tps_id
        WHERE v.election_id = $1 GROUP BY 1, 2`,
      [electionId],
    )
  ).rows;
  if (leaves.length === 0 || counted.some((c) => c.group_key === null)) return { state: "UNAVAILABLE", sealedAt };

  const candidates = (
    await query<{ id: number; number: number; name: string }>(
      `SELECT id, number, name FROM candidates
        WHERE election_id = $1 AND ((deleted_at IS NULL AND status::text = ANY($2::text[])) OR id = ANY($3::bigint[])) ORDER BY number, id`,
      [electionId, PUBLIC_STATUSES, counted.map((c) => c.candidate_id)],
    )
  ).rows;
  const vector = (keys: ReadonlySet<string>): CandidateVotes[] =>
    candidates.map(({ id }) => ({ candidate_id: id, votes: counted.reduce((n, c) => n + (c.candidate_id === id && keys.has(c.group_key!) ? c.votes : 0), 0) }));
  const sum = (v: readonly CandidateVotes[]) => v.reduce((n, c) => n + c.votes, 0);

  const groups = [...new Set(leaves.map((l) => l.group_key))]
    .map((key): PublishedGroup => {
      const votes = vector(new Set([key]));
      const own = leaves.filter((l) => l.group_key === key).sort((a, b) => compareLeafKeys({ tpsId: a.tps_id }, { tpsId: b.tps_id }));
      return { key, leaves: own.map(({ channel, tps_id, tps_code, tps_name }) => ({ channel, tps_id, tps_code, tps_name })), total_votes: sum(votes), candidates: votes };
    })
    .sort((a, b) => groupOrder(a) - groupOrder(b) || compareLeafKeys({ tpsId: a.leaves[0].tps_id }, { tpsId: b.leaves[0].tps_id }));

  const overall = vector(new Set(groups.map((g) => g.key)));
  const totalVotes = sum(overall);
  if (totalVotes < MIN_GROUP_VOTES) return { state: "WITHHELD", sealedAt, totalVotes };
  // The seal never stores such a partition.
  if (groups.some((g) => g.total_votes < MIN_GROUP_VOTES)) return { state: "UNAVAILABLE", sealedAt };

  const pure = groups.every((g) => g.leaves.every((l) => l.channel === g.leaves[0].channel));
  const channels = (["ONLINE", "TPS"] as const)
    .map((channel) => ({ channel, keys: new Set(groups.filter((g) => g.leaves[0].channel === channel).map((g) => g.key)) }))
    .filter((c) => c.keys.size > 0)
    .map(({ channel, keys }) => {
      const votes = vector(keys);
      return { channel, total_votes: sum(votes), candidates: votes };
    });
  return { state: "PUBLISHED", sealedAt, totalVotes, candidates, overall, groups, channels: pure ? channels : null };
}

/** The share in percent, unrounded (Go's candidate statistics). */
export const percentage = (votes: number, total: number): number => (total > 0 ? (votes * 100) / total : 0);

export type CandidateStats = { total_votes: number; percentage: number };

/** Overall numbers per candidate id; null unless they are published. */
export async function publishedStats(electionId: number): Promise<Map<number, CandidateStats> | null> {
  const p = await readPublication(electionId);
  if (p.state !== "PUBLISHED") return null;
  return new Map(p.overall.map((c) => [c.candidate_id, { total_votes: c.votes, percentage: percentage(c.votes, p.totalVotes) }]));
}
