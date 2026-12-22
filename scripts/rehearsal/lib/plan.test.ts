// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { perRoute, percentile, type Sample } from "./metrics";
import { makePlan, makeVoters, NIM, ROLL_SIZE, VOTERS_WHO_VOTE } from "./plan";
import { CURRENT, neededFor, simulate } from "./signin";
import { published } from "./splits";
import { Journal } from "./state";
import { costOf, functionOf } from "./usage";

describe("the made-up electorate", () => {
  const voters = makeVoters(36);
  it("is the same for the same seed and visibly fictional", () => {
    expect(makeVoters(36)).toEqual(voters);
    expect(makeVoters(37)).not.toEqual(voters);
    expect(voters).toHaveLength(ROLL_SIZE);
    expect(new Set(voters.map((v) => v.nim)).size).toBe(ROLL_SIZE);
    expect(voters.every((v) => NIM.test(v.nim) && /^(Pemilih|Dosen|Staf) Uji \d{4}$/.test(v.name))).toBe(true);
    expect(makePlan(36).candidates).toHaveLength(3);
  });
  it("has a station and a faculty under five, every kind of visit and every kind of voter", () => {
    expect(voters.filter((v) => v.candidate !== null)).toHaveLength(VOTERS_WHO_VOTE);
    expect(voters.filter((v) => v.channel === "C")).toHaveLength(3);
    expect(Math.min(...[...Map.groupBy(voters, (v) => v.faculty).values()].map((g) => g.length))).toBeLessThan(5);
    expect(new Set(voters.map((v) => v.type)).size).toBe(3);
    expect(new Set(voters.flatMap((v) => (v.visit ? [v.visit] : []))).size).toBe(7);
  });
});

describe("journal", () => {
  it("keeps what was finished and drops a line cut off by a kill", async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rehearsal-journal-")), "journal.jsonl");
    const a = new Journal(file);
    a.put("election", 7);
    fs.appendFileSync(file, '["candidate:1",');
    const b = new Journal(file);
    expect(b.has("candidate:1")).toBe(false);
    expect(await b.once("election", () => Promise.reject(new Error("made twice")))).toBe(7);
    b.put("candidate:1", 3);
    expect(new Journal(file).under("candidate:")).toEqual([["1", 3]]);
    fs.rmSync(path.dirname(file), { recursive: true });
  });
});

describe("measurements", () => {
  const s = (o: Partial<Sample>): Sample => ({ stage: "x", route: "GET /a", status: 200, ms: 10, out: 100, in: 200, cache: null, proxied: false, kind: "app", ...o });
  it("takes percentiles by nearest rank", () => {
    const v = Array.from({ length: 100 }, (_, i) => i + 1);
    expect([50, 95, 99].map((p) => percentile(v, p))).toEqual([50, 95, 99]);
    expect(percentile([7], 99)).toBe(7);
  });
  it("leaves refused sign-ins out of the times, and counts them", () => {
    const [, row] = perRoute([s({ ms: 500 }), s({ ms: 2, status: 429 })]);
    expect(row.slice(1, 6)).toEqual(["2", "500", "500", "500", "200:1 429:1"]);
  });
  it("counts an invocation for the proxy and for each answer the CDN did not have", () => {
    expect(costOf([s({}), s({ cache: "HIT" }), s({ cache: "PRERENDER", proxied: true }), s({ kind: "static" }), s({ kind: "storage" })])).toMatchObject({ requests: 4, invocations: 2, routes: { "/a": 1, proxy: 1 } });
    expect(functionOf("GET /api/v1/elections/{id}/results")).toBe(functionOf("/api/v1/elections/[electionID]/results"));
  });
});

describe("the opening under the sign-in limits", () => {
  it("lets the address limit through for five minutes, then the pair counter locks the rest until its window ends", () => {
    const r = simulate(CURRENT, { voters: 200, addresses: 1, activate: false })!;
    expect(r).toMatchObject({ minutes: 20, hashes: 200, locked: 100 });
    expect(r.perMinute.slice(0, 6)).toEqual([20, 20, 20, 20, 20, 0]);
  });
  it("is bound by the cap when the addresses are many", () => {
    expect(simulate(CURRENT, { voters: 200, addresses: 200, activate: false })!.perMinute.slice(0, 6)).toEqual([30, 30, 30, 30, 30, 0]);
  });
  it("finds limits for five minutes from one address, with the address below the cap", () => {
    const { limits, outcome } = neededFor(200, 5, false);
    expect(limits).toMatchObject({ ip: 40, cap: 50 });
    expect(outcome.locked).toBe(0);
  });
});

describe("published groups", () => {
  it("merges a very small station with the next smallest", () => {
    const p = published({ name: "", online: 120, stations: { a: 50, b: 27, c: 3 } });
    expect(p.channels).toBe(true);
    expect(p.rows.filter((r) => r[2].startsWith("only together")).map((r) => r[0])).toEqual(["b", "c"]);
  });
  it("hides the channel totals when the only station is very small", () => {
    expect(published({ name: "", online: 196, stations: { a: 4 } }).channels).toBe(false);
  });
});
