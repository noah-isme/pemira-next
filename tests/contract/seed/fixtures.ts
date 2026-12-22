/**
 * Fixture elections for the contract harness: one election parked in each phase.
 *
 * Clock handling (plan step 3): every date is written relative to the moment of
 * seeding. Each phase is PHASE_DAYS long and the seeding moment sits in the middle
 * of the fixture's target phase, so every phase boundary of every election is
 * PHASE_DAYS/2 (5 days) away from the seeding moment. A run that starts within a
 * few hours of seeding can therefore never cross a boundary, and Go's lazy status
 * transitions (`checkAndAutoUpdateStatus`, `ensureElectionStatus`) cannot fire
 * mid-run. The stored `status` already matches the phase, so no transition is due.
 */

export const DAY_MS = 86_400_000;
export const PHASE_DAYS = 10;
/** Minimum distance between the seeding moment and any phase boundary (acceptance: >= 1 day). */
export const MIN_BOUNDARY_DISTANCE_MS = (PHASE_DAYS / 2) * DAY_MS;

export const PHASE_KEYS = [
  "REGISTRATION",
  "VERIFICATION",
  "CAMPAIGN",
  "QUIET_PERIOD",
  "VOTING",
  "RECAP",
] as const;
export type PhaseKey = (typeof PHASE_KEYS)[number];

/** Column prefixes in `elections` for each phase key. */
export const PHASE_COLUMNS: Record<PhaseKey, [string, string]> = {
  REGISTRATION: ["registration_start_at", "registration_end_at"],
  VERIFICATION: ["verification_start_at", "verification_end_at"],
  CAMPAIGN: ["campaign_start_at", "campaign_end_at"],
  QUIET_PERIOD: ["quiet_start_at", "quiet_end_at"],
  VOTING: ["voting_start_at", "voting_end_at"],
  RECAP: ["recap_start_at", "recap_end_at"],
};

export interface FixtureElection {
  id: number;
  code: string;
  slug: string;
  name: string;
  status: string;
  /** Index into PHASE_KEYS of the phase "now" sits in; -1 = before all, 6 = after all. */
  phaseIndex: number;
  currentPhase: string | null;
}

/** Election 1 is the active election (app_settings.active_election_id) used by the scenario. */
export const FIXTURE_ELECTIONS: FixtureElection[] = [
  { id: 1, code: "FX-VOTING", slug: "fx-voting", name: "Fixture Voting", status: "VOTING_OPEN", phaseIndex: 4, currentPhase: "VOTING" },
  { id: 2, code: "FX-REGISTRATION", slug: "fx-registration", name: "Fixture Registration", status: "REGISTRATION", phaseIndex: 0, currentPhase: "REGISTRATION" },
  { id: 3, code: "FX-VERIFICATION", slug: "fx-verification", name: "Fixture Verification", status: "VERIFICATION", phaseIndex: 1, currentPhase: "VERIFICATION" },
  { id: 4, code: "FX-CAMPAIGN", slug: "fx-campaign", name: "Fixture Campaign", status: "CAMPAIGN", phaseIndex: 2, currentPhase: "CAMPAIGN" },
  { id: 5, code: "FX-QUIET", slug: "fx-quiet", name: "Fixture Quiet Period", status: "QUIET_PERIOD", phaseIndex: 3, currentPhase: "QUIET_PERIOD" },
  { id: 6, code: "FX-RECAP", slug: "fx-recap", name: "Fixture Recap", status: "RECAP", phaseIndex: 5, currentPhase: "RECAP" },
  { id: 7, code: "FX-DRAFT", slug: "fx-draft", name: "Fixture Draft (future)", status: "DRAFT", phaseIndex: -1, currentPhase: null },
  { id: 8, code: "FX-ARCHIVED", slug: "fx-archived", name: "Fixture Archived (past)", status: "ARCHIVED", phaseIndex: 6, currentPhase: null },
];

export interface PhaseWindow {
  key: PhaseKey;
  start: Date;
  end: Date;
}

/** Phase windows of a fixture relative to `now`: phase i spans now + (i - k) * 10d +- 5d. */
export function phaseWindows(now: Date, phaseIndex: number): PhaseWindow[] {
  const half = (PHASE_DAYS / 2) * DAY_MS;
  return PHASE_KEYS.map((key, i) => {
    const mid = now.getTime() + (i - phaseIndex) * PHASE_DAYS * DAY_MS;
    return { key, start: new Date(mid - half), end: new Date(mid + half) };
  });
}

/** Smallest distance in ms between `at` and any boundary of any fixture election seeded at `seededAt`. */
export function minBoundaryDistance(seededAt: Date, at: Date = seededAt): number {
  let min = Infinity;
  for (const e of FIXTURE_ELECTIONS) {
    for (const w of phaseWindows(seededAt, e.phaseIndex)) {
      min = Math.min(min, Math.abs(w.start.getTime() - at.getTime()), Math.abs(w.end.getTime() - at.getTime()));
    }
  }
  return min;
}

/** Phase that contains `at` for a fixture, using Go's rule start <= at < end. */
export function phaseAt(seededAt: Date, e: FixtureElection, at: Date): PhaseKey | null {
  for (const w of phaseWindows(seededAt, e.phaseIndex)) {
    if (at.getTime() >= w.start.getTime() && at.getTime() < w.end.getTime()) return w.key;
  }
  return null;
}
