/** The scoring itself: it must catch a leak that an overall accuracy hides, and must not flag ignorance. */
import { describe, expect, test } from "vitest";
import { publishedGuess, scoreAttack, seeded, shuffled, spearman, type Ballot } from "./lib/score";

const random = seeded(1);
const ballots: Ballot[] = Array.from({ length: 600 }, (_, voter) => {
  const x = random();
  return { voter, group: voter < 400 ? "ONLINE" : "TPS:1", candidate: x < 0.4 ? 1 : x < 0.7 ? 2 : 3 };
});
const truth = new Map(ballots.map((b) => [b.voter, b.candidate]));
const published = publishedGuess(ballots);

describe("chance bound", () => {
  test("the bound is 1/(k-1) plus three standard errors of the subset", () => {
    const s = scoreAttack(ballots, published, 3);
    const n = ballots.filter((b) => published.get(b.voter) !== b.candidate).length;
    expect(s.conditional).toMatchObject({ n, accuracy: 0, passes: true });
    expect(s.conditional.limit).toBeCloseTo(0.5 + 3 * Math.sqrt(0.25 / n), 10);
    expect(s.overall.accuracy).toBeCloseTo(1 - n / 600, 10);
    expect(s.verdict).toBe("within");
  });

  test("a perfect link fails both layers", () => {
    expect(scoreAttack(ballots, truth, 3)).toMatchObject({ conditional: { accuracy: 1, passes: false }, overall: { accuracy: 1, passes: false } });
  });

  test("random guesses and the ballots dealt out at random stay within chance", () => {
    for (let seed = 2; seed < 30; seed++) {
      const r = seeded(seed);
      const dealt = shuffled(ballots.map((b) => b.candidate), r);
      expect(scoreAttack(ballots, new Map(ballots.map((b, i) => [b.voter, dealt[i]])), 3).verdict).toBe("within");
      expect(scoreAttack(ballots, new Map(ballots.map((b) => [b.voter, 1 + Math.floor(r() * 3)])), 3).verdict).toBe("within");
    }
  });

  test("a link that is perfect for a sixth of the voters fails layer 2, whether it abstains or guesses for the rest", () => {
    const large: Ballot[] = Array.from({ length: 3000 }, (_, voter) => ({ voter, group: "ONLINE", candidate: [1, 1, 1, 1, 2, 2, 2, 3, 3, 3][Math.floor(random() * 10)] }));
    const known = (b: Ballot) => b.voter % 6 === 0;
    const abstains = new Map(large.map((b) => [b.voter, known(b) ? b.candidate : null]));
    expect(scoreAttack(large, abstains, 3)).toMatchObject({ conditional: { accuracy: 1, passes: false }, overall: { passes: true }, verdict: "exceeds" });
    const guesses = new Map(large.map((b) => [b.voter, known(b) ? b.candidate : 2 + Math.floor(random() * 2)]));
    expect(scoreAttack(large, guesses, 3)).toMatchObject({ conditional: { passes: false }, overall: { passes: true }, verdict: "exceeds" });
  });

  test("a perfect link of up to nine voters is inconclusive, never within chance; of ten it exceeds", () => {
    const hard = ballots.filter((b) => published.get(b.voter) !== b.candidate);
    const link = (n: number) => scoreAttack(ballots, new Map(hard.slice(0, n).map((b) => [b.voter, b.candidate])), 3).verdict;
    expect([1, 9, 10].map(link)).toEqual(["inconclusive", "inconclusive", "exceeds"]);
    const easy = ballots.filter((b) => published.get(b.voter) === b.candidate).slice(0, 5);
    expect(scoreAttack(ballots, new Map(easy.map((b) => [b.voter, b.candidate])), 3).verdict).toBe("inconclusive");
    expect(scoreAttack(ballots, new Map(), 3).verdict).toBe("within"); // names nobody
  });

  test("rank correlation", () => {
    const n = 200;
    const up = Array.from({ length: n }, (_, i) => i);
    expect(spearman(up, up)).toBe(1);
    expect(spearman(up, [...up].reverse())).toBe(-1);
    expect(Math.abs(spearman(up, shuffled(up, seeded(7))))).toBeLessThan(3 / Math.sqrt(n));
  });
});
