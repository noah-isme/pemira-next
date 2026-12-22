/**
 * How often the two devices of a station visit ask the server, and what they do when it does not answer
 * (docs/tps-flow.md 8 and 9). One place, so step 36 can tune it: the budget tests recompute the cost of a
 * polling-station hour from these values.
 */
const SECOND = 1000
const MINUTE = 60 * SECOND

/** The voter's phone, `GET /voting/tps/status`. */
export const PHONE_POLL = {
  /** While a check-in is PENDING: quick at first, when an operator is likely to be looking at it. */
  fastMs: 3 * SECOND,
  fastForMs: 30 * SECOND,
  slowMs: 5 * SECOND,
  /** While the dashboard QR is on screen, waiting to be scanned. */
  qrMs: 5 * SECOND,
  qrStopAfterMs: 3 * MINUTE,
  maxBackoffMs: 30 * SECOND,
}

/** The operator's panel, `GET .../checkins?status=OPEN`. */
export const PANEL_POLL = {
  busyMs: 5 * SECOND,
  idleMs: 15 * SECOND,
  hiddenMs: 30 * SECOND,
  /** The panel stays busy this long after the last sign of activity. */
  activityWindowMs: 2 * MINUTE,
  maxBackoffMs: 60 * SECOND,
  offlineAfterFailures: 3,
  /** `dashboard` and `stats/timeline` are not polled; they are loaded again this often. */
  overviewMs: 5 * MINUTE,
}

/** A failed poll waits twice as long as the one before, give or take this share. */
export const BACKOFF_JITTER = 0.2

export const REQUEST_TIMEOUT = { getMs: 8 * SECOND, postMs: 15 * SECOND }

/** Waits between automatic repeats. Only for requests that are safe to repeat. */
export const RETRY_DELAYS_MS = {
  idempotentPost: [2, 4, 8].map((s) => s * SECOND),
  cast: [2, 4, 8, 16].map((s) => s * SECOND),
}
