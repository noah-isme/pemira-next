/**
 * Reading the per-candidate numbers out of any answer, and the rules they must obey (plan "Verification" 2): each
 * vector is a sum of whole stored groups, and no combination of vectors gives a group under five. Used by the sweep over
 * every GET handler (tests/integration/sweep/published-data.test.ts) and by `pnpm rehearsal:verify` on a deployed copy.
 */
/** Votes per candidate id; `partial` when the answer holds one candidate only. */
export type Vector = { where: string; votes: Record<string, number>; partial: boolean };
export type Votes = Record<string, number>;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
/** The votes of one candidate object: `votes` next to `candidate_id`, or `stats.total_votes` next to `id`. */
function entry(v: unknown): [string, number] | null {
  if (!isObj(v)) return null;
  if (typeof v.votes === "number" && v.candidate_id !== undefined) return [String(v.candidate_id), v.votes];
  if (isObj(v.stats) && typeof v.stats.total_votes === "number") return [String(v.id), v.stats.total_votes];
  return null;
}

export function vectorsIn(body: unknown, where: string): Vector[] {
  const out: Vector[] = [];
  const walk = (v: unknown, path: string) => {
    if (Array.isArray(v)) {
      const entries = v.map(entry);
      if (v.length > 0 && entries.every((e) => e !== null)) out.push({ where: `${where} ${path}`, votes: Object.fromEntries(entries as [string, number][]), partial: false });
      else v.forEach((x, i) => walk(x, `${path}[${i}]`));
      return;
    }
    if (!isObj(v)) return;
    const single = entry(v);
    if (single) out.push({ where: `${where} ${path}`, votes: Object.fromEntries([single]), partial: true });
    for (const [k, x] of Object.entries(v)) {
      if (k === "candidate_votes" && isObj(x) && Object.keys(x).length > 0) out.push({ where: `${where} ${path}.${k}`, votes: x as Votes, partial: false });
      else walk(x, `${path}.${k}`);
    }
  };
  walk(body, "$");
  return out;
}
/** How many findings of the shared detector (tests/contract/lib/per-candidate.ts) the vectors account for. */
export const accounted = (vs: Vector[]) => vs.reduce((n, v) => n + (v.where.endsWith(".candidate_votes") ? 1 : Object.keys(v.votes).length), 0);

export type Union = { members: number; votes: Votes };
/** Every sum of whole stored groups; the last one is the whole election. */
export function unions(groups: readonly Votes[]): Union[] {
  const out: Union[] = [];
  for (let m = 1; m < 1 << groups.length; m++) {
    const votes: Votes = {};
    groups.forEach((g, i) => m & (1 << i) && Object.entries(g).forEach(([k, n]) => (votes[k] = (votes[k] ?? 0) + n)));
    out.push({ members: m, votes });
  }
  return out;
}
export const same = (a: Votes, b: Votes) => [...new Set([...Object.keys(a), ...Object.keys(b)])].every((k) => (a[k] ?? 0) === (b[k] ?? 0));

/** A whole vector must be one of the unions; a single candidate's number must be the overall one. */
export function isPublishable(v: Vector, allowed: readonly Union[]): boolean {
  const overall = allowed[allowed.length - 1].votes;
  return v.partial ? Object.entries(v.votes).every(([k, n]) => overall[k] === n) : allowed.some((u) => same(u.votes, v.votes));
}

/**
 * Which groups each published vector covers, then every sum and difference of them: the total votes of each set of whole
 * groups somebody can compute. `published`: how many different vectors there were.
 */
export function reachable(groups: readonly Votes[], vectors: readonly Vector[]): { published: number; totals: number[] } {
  const allowed = unions(groups);
  const published = [...new Set(vectors.filter((v) => !v.partial).map((v) => allowed.find((u) => same(u.votes, v.votes))!.members))];
  const reach = new Set<string>();
  const coverage = published.map((m) => groups.map((_g, i) => (m >> i) & 1));
  for (let i = 0; i < 3 ** coverage.length; i++) {
    const combined = groups.map((_g, j) => coverage.reduce((n, c, k) => n + ((Math.floor(i / 3 ** k) % 3) - 1) * c[j], 0));
    if (combined.every((x) => x === 0 || x === 1) && combined.includes(1)) reach.add(combined.join(""));
  }
  const totals = [...reach].map((r) => groups.filter((_g, i) => r[i] === "1").reduce((n, g) => n + Object.values(g).reduce((a, b) => a + b, 0), 0));
  return { published: published.length, totals };
}
