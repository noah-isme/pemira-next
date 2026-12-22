import "server-only";

/**
 * The published groups of an election (plan "Publication function and small-group suppression", steps 1 to 5), as a
 * pure function. Only the seal calls it, once per election, and stores the result in `published_groups`; every read
 * uses the stored rows (./publication.ts).
 */
export type Channel = "ONLINE" | "TPS";
export type Leaf = { channel: Channel; tpsId: number | null; votes: number };
export type GroupedLeaf = Leaf & { groupKey: string };

/** No per-candidate number is published for fewer votes than this. */
export const MIN_GROUP_VOTES = 5;
export const RESIDUAL = "RESIDUAL";

export const leafKey = (l: Pick<Leaf, "tpsId">): string => (l.tpsId === null ? "ONLINE" : `TPS:${l.tpsId}`);

/** The order of leaf keys: ONLINE before any station, stations by numeric id. */
export const compareLeafKeys = (a: Pick<Leaf, "tpsId">, b: Pick<Leaf, "tpsId">): number => (a.tpsId ?? 0) - (b.tpsId ?? 0);

/**
 * Every leaf under five votes goes into one residual group. While that group holds a leaf and has fewer than five
 * votes, it absorbs the next remaining leaf by ascending votes, then ascending leaf key: a total order, so equal
 * counts are always broken the same way. A leaf without votes counts as a leaf under five like any other.
 */
export function computeGroups(leaves: readonly Leaf[]): GroupedLeaf[] {
  const ordered = [...leaves].sort((a, b) => a.votes - b.votes || compareLeafKeys(a, b));
  let merged = ordered.filter((l) => l.votes < MIN_GROUP_VOTES).length;
  let votes = ordered.slice(0, merged).reduce((n, l) => n + l.votes, 0);
  while (merged > 0 && votes < MIN_GROUP_VOTES && merged < ordered.length) votes += ordered[merged++].votes;
  return ordered.map((l, i) => ({ ...l, groupKey: i < merged ? RESIDUAL : leafKey(l) })).sort(compareLeafKeys);
}
