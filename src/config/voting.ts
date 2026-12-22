/**
 * Casts of one voter per minute, online and at a station together (docs/tps-flow.md 5.1), counted before the vote
 * engine is entered. The phone's own repeats (`RETRY_DELAYS_MS.cast`) are at most five in a minute, and a voter who
 * then checks and sends again by hand reaches about ten: three times that is left for a second tab or device. A voter
 * who has voted is never refused.
 */
export const CAST_LIMIT_PER_VOTER = 30
