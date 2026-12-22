// @vitest-environment node
/**
 * Phase derivation and the lazy status transition (plan step 20), ported from the behaviour of
 * pemira-api/internal/election/service.go (buildPhasesList, deriveCurrentPhase, checkAndAutoUpdateStatus; Go
 * has no unit tests of its own for them). Boundary instants are taken through the injectable clock
 * (src/server/clock.ts), exactly as the read path takes them.
 */
import { describe, expect, test } from "vitest";
import { manualClock, now, withClock } from "@/server/clock";
import { AUTO_OPEN_FROM, buildPhases, deriveCurrentPhase, inWindow, lazyTransition, type ElectionStatus, type PhaseWindows } from "@/server/election/phase";

const T0 = new Date("2026-12-21T00:00:00.000Z");
const H = 3_600_000;
const at = (h: number, ms = 0) => new Date(T0.getTime() + h * H + ms);

/** Six back-to-back phases of 10 hours each: registration starts at T0, recap ends at T0+60h. */
function windows(): PhaseWindows {
  return {
    registration_start_at: at(0),
    registration_end_at: at(10),
    verification_start_at: at(10),
    verification_end_at: at(20),
    campaign_start_at: at(20),
    campaign_end_at: at(30),
    quiet_start_at: at(30),
    quiet_end_at: at(40),
    voting_start_at: at(40),
    voting_end_at: at(50),
    recap_start_at: at(50),
    recap_end_at: at(60),
  };
}

describe("buildPhases (Go buildPhasesList)", () => {
  test("all six phases in the fixed order with Go's labels", () => {
    expect(buildPhases(windows()).map((p) => [p.key, p.label])).toEqual([
      ["REGISTRATION", "Pendaftaran"],
      ["VERIFICATION", "Verifikasi Berkas"],
      ["CAMPAIGN", "Masa Kampanye"],
      ["QUIET_PERIOD", "Masa Tenang"],
      ["VOTING", "Voting"],
      ["RECAP", "Rekapitulasi"],
    ]);
  });
  test("a phase with only one bound set is left out; none set gives an empty list", () => {
    const w = { ...windows(), verification_end_at: null, recap_start_at: null };
    expect(buildPhases(w).map((p) => p.key)).toEqual(["REGISTRATION", "CAMPAIGN", "QUIET_PERIOD", "VOTING"]);
    const empty = Object.fromEntries(Object.keys(windows()).map((k) => [k, null])) as unknown as PhaseWindows;
    expect(buildPhases(empty)).toEqual([]);
  });
});

describe("deriveCurrentPhase at boundary instants (start inclusive, end exclusive)", () => {
  const phases = buildPhases(windows());
  const phaseAt = (d: Date) => withClock(d, () => deriveCurrentPhase(phases, now()));

  test("one millisecond before the first phase: none", () => {
    expect(phaseAt(at(0, -1))).toBeNull();
  });
  test("exactly at a start: that phase", () => {
    expect(phaseAt(at(0))).toBe("REGISTRATION");
    expect(phaseAt(at(40))).toBe("VOTING");
  });
  test("one millisecond before an end: still that phase", () => {
    expect(phaseAt(at(10, -1))).toBe("REGISTRATION");
    expect(phaseAt(at(50, -1))).toBe("VOTING");
  });
  test("exactly at a shared boundary: the next phase, never both", () => {
    expect(phaseAt(at(10))).toBe("VERIFICATION");
    expect(phaseAt(at(20))).toBe("CAMPAIGN");
    expect(phaseAt(at(30))).toBe("QUIET_PERIOD");
    expect(phaseAt(at(50))).toBe("RECAP");
  });
  test("exactly at the last end, and after: none", () => {
    expect(phaseAt(at(60))).toBeNull();
    expect(phaseAt(at(1000))).toBeNull();
  });
  test("a gap between phases: none; overlapping phases: the first in Go's order", () => {
    const gap = buildPhases({ ...windows(), campaign_end_at: at(25) });
    expect(withClock(at(27), () => deriveCurrentPhase(gap, now()))).toBeNull();
    const overlap = buildPhases({ ...windows(), registration_end_at: at(45) });
    expect(withClock(at(42), () => deriveCurrentPhase(overlap, now()))).toBe("REGISTRATION");
  });
  test("a moving clock is read at each call", () => {
    const clock = manualClock(at(40, -1));
    withClock(clock.now, () => {
      expect(deriveCurrentPhase(phases, now())).toBe("QUIET_PERIOD");
      clock.advance(1);
      expect(deriveCurrentPhase(phases, now())).toBe("VOTING");
    });
  });
  test("inWindow is half-open", () => {
    expect(inWindow(at(1), at(2), at(1))).toBe(true);
    expect(inWindow(at(1), at(2), at(2))).toBe(false);
    expect(inWindow(at(1), at(2), at(1, -1))).toBe(false);
  });
});

describe("lazyTransition (Go checkAndAutoUpdateStatus) at boundary instants", () => {
  const e = (status: ElectionStatus, extra: Partial<{ admin_closed_at: Date | null; sealed_at: Date | null }> = {}) => ({
    status,
    voting_start_at: at(40),
    voting_end_at: at(50),
    ...extra,
  });
  const due = (status: ElectionStatus, d: Date, extra = {}) => withClock(d, () => lazyTransition(e(status, extra), now()));

  test("opening: nothing one millisecond before the voting start; VOTING_OPEN exactly at it, from every pre-voting status", () => {
    for (const s of AUTO_OPEN_FROM) {
      expect(due(s, at(40, -1))).toBeNull();
      expect(due(s, at(40))).toEqual({ from: s, to: "VOTING_OPEN" });
      expect(due(s, at(50, -1))).toEqual({ from: s, to: "VOTING_OPEN" });
    }
    expect([...AUTO_OPEN_FROM].sort()).toEqual(["CAMPAIGN", "QUIET_PERIOD", "REGISTRATION", "VERIFICATION"]);
  });
  test("never opens a DRAFT, a closed, recapped or archived election, or one already open", () => {
    for (const s of ["DRAFT", "VOTING_OPEN", "VOTING_CLOSED", "CLOSED", "RECAP", "ARCHIVED"] as ElectionStatus[]) expect(due(s, at(45))).toBeNull();
  });
  test("never reopens an election an admin closed, nor a sealed one (target-schema guards)", () => {
    expect(due("CAMPAIGN", at(45), { admin_closed_at: at(41) })).toBeNull();
    expect(due("CAMPAIGN", at(45), { sealed_at: at(41) })).toBeNull();
  });
  test("closing: an open election stays open one millisecond before the end and closes exactly at it", () => {
    expect(due("VOTING_OPEN", at(50, -1))).toBeNull();
    expect(due("VOTING_OPEN", at(50))).toEqual({ from: "VOTING_OPEN", to: "VOTING_CLOSED" });
    expect(due("VOTING_OPEN", at(500))).toEqual({ from: "VOTING_OPEN", to: "VOTING_CLOSED" });
  });
  test("after the end, a status other than VOTING_OPEN is left alone (Go: no jump from CAMPAIGN to closed)", () => {
    for (const s of ["CAMPAIGN", "DRAFT", "VOTING_CLOSED", "RECAP"] as ElectionStatus[]) expect(due(s, at(50))).toBeNull();
  });
  test("before the window an open election is left alone", () => {
    expect(due("VOTING_OPEN", at(39))).toBeNull();
  });
  test("either voting bound missing: never a transition", () => {
    expect(withClock(at(45), () => lazyTransition({ status: "CAMPAIGN", voting_start_at: null, voting_end_at: at(50) }, now()))).toBeNull();
    expect(withClock(at(55), () => lazyTransition({ status: "VOTING_OPEN", voting_start_at: at(40), voting_end_at: null }, now()))).toBeNull();
  });
});
