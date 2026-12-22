import "server-only";

/**
 * Phase derivation and the lazy status transition, as pure functions of an election row and an instant
 * (port of pemira-api/internal/election/service.go: buildPhasesList, deriveCurrentPhase,
 * checkAndAutoUpdateStatus). Callers pass `now()` from src/server/clock.ts, so boundary instants are tested
 * through the injectable clock.
 */
export type ElectionStatus =
  | "DRAFT"
  | "REGISTRATION"
  | "VERIFICATION"
  | "CAMPAIGN"
  | "QUIET_PERIOD"
  | "VOTING_OPEN"
  | "VOTING_CLOSED"
  | "CLOSED"
  | "RECAP"
  | "ARCHIVED";

export type PhaseKey = "REGISTRATION" | "VERIFICATION" | "CAMPAIGN" | "QUIET_PERIOD" | "VOTING" | "RECAP";

export type PhaseWindows = {
  registration_start_at: Date | null;
  registration_end_at: Date | null;
  verification_start_at: Date | null;
  verification_end_at: Date | null;
  campaign_start_at: Date | null;
  campaign_end_at: Date | null;
  quiet_start_at: Date | null;
  quiet_end_at: Date | null;
  voting_start_at: Date | null;
  voting_end_at: Date | null;
  recap_start_at: Date | null;
  recap_end_at: Date | null;
};

export type ElectionPhase = { key: PhaseKey; label: string; start_at: Date; end_at: Date };

const PHASES: readonly { key: PhaseKey; label: string; start: keyof PhaseWindows; end: keyof PhaseWindows }[] = [
  { key: "REGISTRATION", label: "Pendaftaran", start: "registration_start_at", end: "registration_end_at" },
  { key: "VERIFICATION", label: "Verifikasi Berkas", start: "verification_start_at", end: "verification_end_at" },
  { key: "CAMPAIGN", label: "Masa Kampanye", start: "campaign_start_at", end: "campaign_end_at" },
  { key: "QUIET_PERIOD", label: "Masa Tenang", start: "quiet_start_at", end: "quiet_end_at" },
  { key: "VOTING", label: "Voting", start: "voting_start_at", end: "voting_end_at" },
  { key: "RECAP", label: "Rekapitulasi", start: "recap_start_at", end: "recap_end_at" },
];

/** The phases whose start and end are both set, in the fixed order (Go's buildPhasesList). */
export function buildPhases(w: PhaseWindows): ElectionPhase[] {
  const out: ElectionPhase[] = [];
  for (const p of PHASES) {
    const s = w[p.start];
    const e = w[p.end];
    if (s && e) out.push({ key: p.key, label: p.label, start_at: s, end_at: e });
  }
  return out;
}

/** A window is current from its start (inclusive) to its end (exclusive). */
export const inWindow = (start: Date, end: Date, at: Date) => at.getTime() >= start.getTime() && at.getTime() < end.getTime();

/** The first phase whose window contains `at`, or null (Go answers "" and omits the field). */
export function deriveCurrentPhase(phases: readonly ElectionPhase[], at: Date): PhaseKey | null {
  for (const p of phases) if (inWindow(p.start_at, p.end_at, at)) return p.key;
  return null;
}

/**
 * Statuses from which a read opens voting when its start has come. Go left DRAFT out, but nothing moves an election out
 * of DRAFT before voting, so one made in the app would never have opened by its schedule (DEV-E6).
 */
export const AUTO_OPEN_FROM: readonly ElectionStatus[] = ["DRAFT", "REGISTRATION", "CAMPAIGN", "QUIET_PERIOD", "VERIFICATION"];

export type LazyTransition = { from: ElectionStatus; to: "VOTING_OPEN" | "VOTING_CLOSED" };

/**
 * The status change a read applies, if any (Go's checkAndAutoUpdateStatus):
 * - inside the voting window, from a pre-voting status: VOTING_OPEN, unless an admin has closed voting
 *   (`admin_closed_at`, which the schema forbids on an open election) or the election is sealed;
 * - at or after the voting end, from VOTING_OPEN: VOTING_CLOSED.
 * Nothing when either voting bound is missing.
 */
export function lazyTransition(
  e: { status: ElectionStatus; voting_start_at: Date | null; voting_end_at: Date | null; admin_closed_at?: Date | null; sealed_at?: Date | null },
  at: Date,
): LazyTransition | null {
  if (!e.voting_start_at || !e.voting_end_at) return null;
  if (inWindow(e.voting_start_at, e.voting_end_at, at)) {
    if (AUTO_OPEN_FROM.includes(e.status) && !e.admin_closed_at && !e.sealed_at) return { from: e.status, to: "VOTING_OPEN" };
    return null;
  }
  if (at.getTime() >= e.voting_end_at.getTime() && e.status === "VOTING_OPEN") return { from: e.status, to: "VOTING_CLOSED" };
  return null;
}
