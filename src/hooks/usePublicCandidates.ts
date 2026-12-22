import { useCallback, useEffect, useState } from 'react'
import { fetchPublicCandidates } from '../services/publicCandidates'
import type { Candidate } from '../types/voting'

type Loaded = { electionId: number; candidates: Candidate[]; failed: boolean }

const none: Candidate[] = []

/** The public candidates of one election; nothing is asked until it is known which one. */
export const usePublicCandidates = (electionId: number | undefined) => {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!electionId) return
    const controller = new AbortController()
    fetchPublicCandidates(electionId, { signal: controller.signal }).then(
      (candidates) => {
        if (!controller.signal.aborted) setLoaded({ electionId, candidates, failed: false })
      },
      (err) => {
        if (controller.signal.aborted) return
        console.error('Gagal memuat kandidat', err)
        setLoaded({ electionId, candidates: none, failed: true })
      },
    )
    return () => controller.abort()
  }, [electionId, attempt])

  const retry = useCallback(() => {
    setLoaded(null)
    setAttempt((n) => n + 1)
  }, [])

  const current = loaded?.electionId === electionId ? loaded : null
  return { candidates: current?.candidates ?? none, loading: !current, failed: current?.failed ?? false, retry }
}
