import { useSyncExternalStore } from 'react'

const subscribe = () => () => {}

/** false on the server and during hydration, true afterwards (and on every client-side render). */
export function useIsClient(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  )
}
