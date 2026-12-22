/**
 * The chance bound (plan "How secrecy is measured", layers 2 and 3) and the rank correlation of layer 1(d).
 *
 * An attack is a guess per voter. Its reference is what the published results already allow: the most popular
 * candidate of the smallest published group that holds the voter. It is scored where that guess is wrong; there, with
 * k candidates, an attack without information is right with probability 1/(k-1).
 *
 * That chance holds when the other candidates are equally popular: with an uneven rest, always naming the runner-up
 * beats 1/(k-1) without any information, so fixtures give the candidates behind the winner equal shares.
 *
 * An attack may abstain (`null` or no entry). Layer 2 then counts only the voters it does name, which is stricter
 * than counting an abstention as wrong.
 *
 * Blind spot: with few voters named, the limit reaches 1 and no accuracy can exceed it (k = 3: up to 9 voters, so
 * even a perfect link of 9 would pass). Such a score is "inconclusive", which is not "within chance". Above that size
 * an imperfect link can still stay under the limit, and so can one hidden by an attack that falls back on the
 * published guess instead of abstaining: the exact checks of layer 1 are what rules those out.
 */
export type Ballot = { voter: number; group: string; candidate: number };
export type Guess = ReadonlyMap<number, number | null>;

export type Score = {
  /** Layer 2: on the voters whom the published guess gets wrong and the attack names. */
  conditional: { n: number; accuracy: number; limit: number; passes: boolean };
  /** Layer 3: over all voters, against the accuracy of the published guess. */
  overall: { n: number; accuracy: number; limit: number; passes: boolean };
  /** "within" the chance bound only if both layers pass and could have failed. */
  verdict: "within" | "exceeds" | "inconclusive";
};

/** The published-results guess of each voter: the most popular candidate of their group (ties: the lowest id). */
export function publishedGuess(ballots: readonly Ballot[]): Map<number, number> {
  const counts = new Map<string, Map<number, number>>();
  for (const b of ballots) {
    const c = counts.get(b.group) ?? new Map<number, number>();
    c.set(b.candidate, (c.get(b.candidate) ?? 0) + 1);
    counts.set(b.group, c);
  }
  const top = new Map([...counts].map(([g, c]) => [g, [...c].sort((x, y) => y[1] - x[1] || x[0] - y[0])[0][0]]));
  return new Map(ballots.map((b) => [b.voter, top.get(b.group)!]));
}

const threeStandardErrors = (p: number, n: number) => (n === 0 ? 0 : 3 * Math.sqrt((p * (1 - p)) / n));

export function scoreAttack(ballots: readonly Ballot[], guess: Guess, candidates: number): Score {
  if (candidates < 2) throw new RangeError("a score needs at least two candidates");
  const published = publishedGuess(ballots);
  const accuracy = (set: readonly Ballot[], g: Guess) => (set.length === 0 ? 0 : set.filter((b) => g.get(b.voter) === b.candidate).length / set.length);

  const hard = ballots.filter((b) => published.get(b.voter) !== b.candidate && (guess.get(b.voter) ?? null) !== null);
  const chance = 1 / (candidates - 1);
  const conditional = { n: hard.length, accuracy: accuracy(hard, guess), limit: chance + threeStandardErrors(chance, hard.length) };
  const base = accuracy(ballots, published);
  const overall = { n: ballots.length, accuracy: accuracy(ballots, guess), limit: base + threeStandardErrors(base, ballots.length) };
  const c = conditional.accuracy <= conditional.limit;
  const o = overall.accuracy <= overall.limit;
  // An attack that names nobody claims nothing; one that names only voters the published guess gets right is unscored.
  const names = [...guess.values()].some((g) => g !== null);
  const blind = conditional.limit >= 1 || overall.limit >= 1 || (names && hard.length === 0);
  return { conditional: { ...conditional, passes: c }, overall: { ...overall, passes: o }, verdict: !c || !o ? "exceeds" : blind ? "inconclusive" : "within" };
}

/** Spearman rank correlation of two sequences without ties. */
export function spearman(a: readonly number[], b: readonly number[]): number {
  const n = a.length;
  if (n !== b.length || n < 2) throw new RangeError("two sequences of equal length, at least 2");
  const rank = (v: readonly number[]) => {
    const out = new Array<number>(n);
    v.map((x, i) => [x, i] as const).sort((x, y) => x[0] - y[0]).forEach(([, i], r) => (out[i] = r));
    return out;
  };
  const [ra, rb] = [rank(a), rank(b)];
  const d2 = ra.reduce((s, r, i) => s + (r - rb[i]) ** 2, 0);
  return 1 - (6 * d2) / (n * (n * n - 1));
}

/** A small deterministic generator (mulberry32), so a statistical test gives the same answer on every run. */
export function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
