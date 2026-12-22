// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { uncached } from "./http";
import { FAR_AHEAD_MS, ORDER, PARTS, schedule, skipped, type Phase } from "./phases";
import { Journal } from "./state";
import { nextLoadId } from "./usage";

describe("the order of the phases", () => {
  const none = () => false;
  const upTo = (p: Phase) => (x: Phase) => ORDER.indexOf(x) <= ORDER.indexOf(p);
  it("lets whole parts and finished predecessors pass", () => {
    expect(skipped(PARTS.vote, none)).toEqual([]);
    expect(skipped(PARTS.all, none)).toEqual([]);
    expect(skipped(PARTS.close, upTo("hostile"))).toEqual([]);
    expect(skipped(["online", "stations"], upTo("accounts"))).toEqual([]);
  });
  it("names a phase left out between two named ones, or named too late", () => {
    expect(skipped(["online", "hostile"], upTo("accounts"))).toEqual(["stations"]);
    expect(skipped(["stations", "online"], upTo("accounts"))).toEqual(["online"]);
    expect(skipped(["roll"], none)).toEqual(["setup"]);
  });
});

describe("the schedule", () => {
  const DAY = 86_400_000;
  const at = Date.UTC(2027, 0, 1);
  const w = schedule(at).map((p) => ({ key: p.key, from: Date.parse(p.start_at), to: Date.parse(p.end_at) }));
  it("keeps voting open for a week, with six phases that do not overlap", () => {
    expect(w.map((p) => p.key)).toEqual(["REGISTRATION", "VERIFICATION", "CAMPAIGN", "QUIET_PERIOD", "VOTING", "RECAP"]);
    expect(w[4]).toEqual({ key: "VOTING", from: at, to: at + 7 * DAY });
    w.slice(1).forEach((p, i) => expect(p.from).toBeGreaterThanOrEqual(w[i].to));
  });
  it("is set days ahead until the opening", () => expect(FAR_AHEAD_MS).toBeGreaterThanOrEqual(6 * DAY));
});

it("a killed load step keeps its number", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rehearsal-load-"));
  const j = new Journal(path.join(dir, "journal.jsonl"));
  expect(nextLoadId(j)).toBe(1);
  j.put("load-started:1", "x");
  expect(nextLoadId(j)).toBe(2);
  j.put("load-started:2", "x");
  j.put("load:2", {});
  expect(nextLoadId(j)).toBe(3);
  fs.rmSync(dir, { recursive: true });
});

it("no two reads share a CDN cache key", () => {
  const paths = Array.from({ length: 8 }, () => uncached("/elections/1/results"));
  expect(new Set(paths).size).toBe(8);
  expect(uncached("/x?page=1")).toMatch(/^\/x\?page=1&_r=/);
});
