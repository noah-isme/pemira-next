/**
 * The server's time, carried forward from its last answer by a clock that only counts (docs/tps-flow.md 9.1).
 * The device's own date is never used: a phone set five minutes wrong still shows the right countdown.
 */
export type ServerClock = { sync: (serverNow: string) => void; now: () => number }

export function createServerClock(): ServerClock {
  let serverAt = NaN
  let receivedAt = 0
  return {
    sync(serverNow) {
      serverAt = Date.parse(serverNow)
      receivedAt = performance.now()
    },
    /** Milliseconds since 1970 by the server's clock; NaN before its first answer. */
    now: () => serverAt + (performance.now() - receivedAt),
  }
}
