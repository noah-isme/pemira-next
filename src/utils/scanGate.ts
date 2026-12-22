/** A code that stays in view is read several times a second; it counts once until it has been gone this long. */
export const SAME_CODE_MS = 5000
/** Any two codes are at least this far apart. */
export const ANY_CODE_MS = 1500

/** Turns the reader's stream of sightings into single scans, one at a time (docs/tps-flow.md 10). */
export function createScanGate() {
  let lastText: string | null = null
  let lastSeen = -Infinity
  let lastAccepted = -Infinity
  let busy = false
  return {
    async offer(text: string, handle: (text: string) => Promise<void>): Promise<void> {
      const now = performance.now()
      const repeated = text === lastText && now - lastSeen < SAME_CODE_MS
      if (repeated) lastSeen = now
      if (repeated || busy || now - lastAccepted < ANY_CODE_MS) return
      lastText = text
      lastSeen = lastAccepted = now
      busy = true
      try {
        await handle(text)
      } finally {
        busy = false
      }
    },
    /** The same code may be read again: its request got no answer. */
    forget() {
      lastText = null
    },
  }
}
