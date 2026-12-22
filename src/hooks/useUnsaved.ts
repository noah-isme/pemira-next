import { useEffect } from 'react'

/** The questions of what is on the page and exists nowhere else; each asked before the page is left. */
const held = new Set<{ question: string }>()

/**
 * While `question` is given, the browser asks before the tab is closed or reloaded, and a sign-out asks `question`
 * first (`useSignOut`): once the session has ended it is too late to stay.
 */
export function useUnsaved(question: string | null): void {
  useEffect(() => {
    if (question === null) return
    const entry = { question }
    held.add(entry)
    const warn = (e: BeforeUnloadEvent) => {
      if (held.has(entry)) e.preventDefault()
    }
    window.addEventListener('beforeunload', warn)
    return () => {
      held.delete(entry)
      window.removeEventListener('beforeunload', warn)
    }
  }, [question])
}

/** What to ask before leaving, or null when nothing would be lost. */
export const unsavedQuestion = (): string | null => [...held][0]?.question ?? null

/** The user has agreed to lose it: the browser does not ask a second time. */
export const giveUpUnsaved = (): void => held.clear()
