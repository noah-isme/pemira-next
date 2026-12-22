/**
 * The per-candidate detector of the route sweep, validated on the Go goldens: Go leaks per-candidate counts
 * on exactly the endpoints the deviation register withholds them from, and the detector must find every one
 * of them and nothing else.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findPerCandidateCounts } from "./lib/per-candidate";
import type { RecordedStep } from "./lib/types";

const DIR = join(__dirname, "golden/steps");
const steps = readdirSync(DIR)
  .sort()
  .map((f) => JSON.parse(readFileSync(join(DIR, f), "utf8")) as RecordedStep);

/** Routes on which Go returns per-candidate numbers (docs/parity/deviations.md, family "secrecy"). */
const LEAKING_ROUTES = new Set([
  "GET /elections/{electionID}/candidates",
  "GET /elections/{electionID}/candidates/{candidateID}",
  "GET /elections/{electionID}/qr-codes",
  "GET /admin/elections/{electionID}/candidates",
  "GET /admin/elections/{electionID}/candidates/{candidateID}",
  "POST /admin/elections/{electionID}/candidates",
  "PUT /admin/elections/{electionID}/candidates/{candidateID}",
  "POST /admin/elections/{electionID}/candidates/{candidateID}/publish",
  "POST /admin/elections/{electionID}/candidates/{candidateID}/qr/generate",
  "GET /admin/monitoring/live-count/{electionID}",
]);

describe("per-candidate detector on the Go goldens", () => {
  it("flags every successful golden on a leaking route and no golden elsewhere", () => {
    const flagged = steps.filter((s) => findPerCandidateCounts(s.body).length > 0);
    const wrong = flagged.filter((s) => !LEAKING_ROUTES.has(`${s.method} ${s.route}`)).map((s) => s.id);
    expect(wrong).toEqual([]);
    const missed = steps
      .filter((s) => LEAKING_ROUTES.has(`${s.method} ${s.route}`) && s.status < 300)
      .filter((s) => findPerCandidateCounts(s.body).length === 0)
      .map((s) => s.id);
    expect(missed).toEqual([]);
    expect(flagged.length).toBeGreaterThanOrEqual(20);
  });

  it("finds the shapes: stats on a candidate, a candidate-id map, a row naming a candidate; zero counts included", () => {
    expect(findPerCandidateCounts({ data: { id: 1, number: 1, name: "A", photo_url: "x", stats: { total_votes: 0 } } })).toHaveLength(1);
    expect(findPerCandidateCounts({ data: { candidate_votes: { "4": 0, "5": 0 } } })).toHaveLength(1);
    expect(findPerCandidateCounts({ data: { results: [{ candidate_number: 2, votes: 7 }] } })).toHaveLength(1);
    expect(findPerCandidateCounts({ data: { hasil: [{ number: 2, name: "B", percentage: 40.5 }] } })).toHaveLength(1);
  });

  it("does not flag turnout: totals, per-channel and per-TPS counts, a candidate list without numbers", () => {
    expect(findPerCandidateCounts({ data: { total_votes: 3, participation: { total_voted: 3 }, tps_stats: [{ tps_id: 3, total_votes: 1 }] } })).toEqual([]);
    expect(findPerCandidateCounts({ data: { votes: { total_cast: 3, online_cast: 2 }, candidates: { total: 2, published: 0 } } })).toEqual([]);
    expect(findPerCandidateCounts({ data: { items: [{ id: 1, number: 1, name: "A", photo_url: "x", status: "PUBLISHED" }] } })).toEqual([]);
  });
});
