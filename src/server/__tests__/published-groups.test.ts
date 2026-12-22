import { describe, expect, test } from "vitest";
import { computeGroups, leafKey, type Leaf } from "../results/groups";

const leaves = (online: number | null, ...stations: number[]): Leaf[] => [
  ...(online === null ? [] : [{ channel: "ONLINE" as const, tpsId: null, votes: online }]),
  ...stations.map((votes, i) => ({ channel: "TPS" as const, tpsId: i + 1, votes })),
];
/** The leaves of the residual group. */
const residual = (l: Leaf[]) => computeGroups(l).filter((g) => g.groupKey === "RESIDUAL").map(leafKey);

describe("published groups (plan: Publication function, steps 1 to 5)", () => {
  test.each<[string, Leaf[], string[]]>([
    ["every leaf of five or more is its own group", leaves(5, 5, 9), []],
    ["stations of 1, 3 and 4 make a residual of 8 by themselves", leaves(20, 1, 3, 4), ["TPS:1", "TPS:2", "TPS:3"]],
    ["ONLINE of 3 with two stations of 50 absorbs the lower-numbered one", leaves(3, 50, 50), ["ONLINE", "TPS:1"]],
    ["a small residual absorbs a large leaf when nothing smaller is left", leaves(40, 2, 60), ["ONLINE", "TPS:1"]],
    ["a tie between ONLINE and a station goes to ONLINE", leaves(10, 2, 10), ["ONLINE", "TPS:1"]],
    ["absorbing goes by votes, not by key", leaves(30, 2, 50, 20), ["TPS:1", "TPS:3"]],
    ["fewer than five votes in all: one group", leaves(2, 1, 1), ["ONLINE", "TPS:1", "TPS:2"]],
    ["a leaf without votes counts as a small leaf", leaves(0, 10, 20), ["ONLINE", "TPS:1"]],
    ["a single leaf", leaves(3), ["ONLINE"]],
  ])("%s", (_name, l, expected) => expect(residual(l)).toEqual(expected));

  test("station ids are ordered as numbers, and the input order does not matter", () => {
    const l: Leaf[] = [null, 10, 9, 2].map((tpsId) => ({ channel: tpsId === null ? "ONLINE" : "TPS", tpsId, votes: tpsId === null ? 1 : 7 }));
    expect(residual(l)).toEqual(["ONLINE", "TPS:2"]);
    expect(computeGroups([...l].reverse())).toEqual(computeGroups(l));
  });

  test("for any small numbers: no group under five unless it is the whole election, and nothing is lost", () => {
    for (let i = 0; i < 7 ** 4; i++) {
      const votes = [i % 7, Math.floor(i / 7) % 7, Math.floor(i / 49) % 7, Math.floor(i / 343)];
      const groups = computeGroups(leaves(votes[0], ...votes.slice(1)));
      const sums = new Map<string, number>();
      for (const g of groups) sums.set(g.groupKey, (sums.get(g.groupKey) ?? 0) + g.votes);
      const total = votes.reduce((a, b) => a + b, 0);
      expect([...sums.values()].reduce((a, b) => a + b, 0)).toBe(total);
      if (total >= 5) expect(Math.min(...sums.values())).toBeGreaterThanOrEqual(5);
      else expect(sums.size).toBe(1);
    }
  });
});
