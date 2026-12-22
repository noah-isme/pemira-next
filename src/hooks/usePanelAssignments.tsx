import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { fetchAssignments } from '../services/tpsPanel'
import type { StationAssignment } from '../types/tpsPanel'

type Assignments = {
  /** null while loading or after a failure. */
  items: StationAssignment[] | null
  failed: boolean
  retry: () => void
}

const AssignmentsContext = createContext<Assignments | null>(null)

/** The stations the signed-in account may open, loaded once for all panel screens. */
export const PanelAssignmentsProvider = ({ children }: { children: ReactNode }) => {
  const [items, setItems] = useState<StationAssignment[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const leaving = new AbortController()
    fetchAssignments(leaving.signal).then(
      (loaded) => {
        setItems(loaded)
        setFailed(false)
      },
      () => {
        if (!leaving.signal.aborted) setFailed(true)
      },
    )
    return () => leaving.abort()
  }, [attempt])

  const retry = useCallback(() => {
    setFailed(false)
    setAttempt((n) => n + 1)
  }, [])
  const value = useMemo(() => ({ items, failed, retry }), [items, failed, retry])
  return <AssignmentsContext.Provider value={value}>{children}</AssignmentsContext.Provider>
}

export const usePanelAssignments = (): Assignments => {
  const context = useContext(AssignmentsContext)
  if (!context) throw new Error('usePanelAssignments must be used within PanelAssignmentsProvider')
  return context
}
