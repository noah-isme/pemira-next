/** Lifetimes and limits of station check-ins (docs/tps-flow.md 2.3 and 5.1), in one place for both sides. */

/** A voter's own check-in waits this long for an operator. */
export const PENDING_LIFETIME_MS = 10 * 60_000
/** From the approval; never beyond the end of voting. */
export const APPROVED_LIFETIME_MS = 15 * 60_000

export const REJECTION_REASON_MAX = 140

/** Check-in attempts per minute. The address limit is generous: a whole station shares its Wi-Fi's address. */
export const CHECKIN_LIMIT_PER_VOTER = 10
export const CHECKIN_LIMIT_PER_IP = 300

export const CHECKIN_PAGE_DEFAULT = 50
export const CHECKIN_PAGE_MAX = 200
