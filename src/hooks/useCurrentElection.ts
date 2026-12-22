import { useCallback, useEffect, useState } from 'react'
import { fetchCurrentElection, NoActiveElectionError, type PublicElection } from '../services/publicElection'

type Current = { state: 'loading' | 'none' | 'error'; election: null } | { state: 'ready'; election: PublicElection }

/** The active election as the server names it. A page that shows data of "the election" asks for it by this id. */
export const useCurrentElection = (): Current & { retry: () => void } => {
  const [current, setCurrent] = useState<Current>({ state: 'loading', election: null })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    fetchCurrentElection({ signal: controller.signal }).then(
      (election) => {
        if (!controller.signal.aborted) setCurrent({ state: 'ready', election })
      },
      (err) => {
        if (controller.signal.aborted) return
        if (!(err instanceof NoActiveElectionError)) console.error('Gagal memuat pemilu aktif', err)
        setCurrent({ state: err instanceof NoActiveElectionError ? 'none' : 'error', election: null })
      },
    )
    return () => controller.abort()
  }, [attempt])

  const retry = useCallback(() => {
    setCurrent({ state: 'loading', election: null })
    setAttempt((n) => n + 1)
  }, [])

  return { ...current, retry }
}
