import { useEffect, useSyncExternalStore } from 'react'
import { getSession, INITIAL_SESSION, loadSession, subscribeSession, type SessionState } from '../state/session'

/**
 * The session state. With `verified` (guards), an `anonymous` that was only assumed on a public page is reported
 * as `loading` while the server is asked. The server render and the hydration pass see `loading`.
 */
export function useSession({ verified = false }: { verified?: boolean } = {}): SessionState {
  const session = useSyncExternalStore(subscribeSession, getSession, () => INITIAL_SESSION)
  const ask = verified && session.assumed
  useEffect(() => {
    if (ask) void loadSession()
  }, [ask])
  return ask ? INITIAL_SESSION : session
}
