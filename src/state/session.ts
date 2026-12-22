import { apiFetch, isApiError, onAccountChanged, onSessionLost, setAccessLifetime, setPageAccount } from '../utils/apiClient'
import { reloadPage } from '../utils/leavePage'
import { areaOf } from '../config/access'
import type { VotingStatus } from '../types/voting'
import { isCastMarker } from './castMarkers'

/**
 * The signed-in user as the browser knows it (plan step 16). The session itself lives in two httpOnly cookies no
 * script can read; this store holds only what `GET /auth/me` answers and never a token. One browser has one
 * session, whatever the role, so voters, operators and admins share this store (`useVotingSession`,
 * `useAdminAuth` are its views).
 *
 * - `loading`: not known yet; guards show a waiting screen and redirect nobody.
 * - `authenticated` / `anonymous`: answered by the server, or `anonymous` with `assumed` when a public page is
 *   opened in a browser that never signed in: public pages then cost no request. A guard asks the server before
 *   it believes an assumption.
 *
 * A page belongs to one account for as long as it is loaded: the first one the server names. Every request says which
 * (`setPageAccount`), so nothing chosen or typed on it can be sent for somebody who signs in over that account in
 * another tab. When `GET /auth/me` names somebody else the page is loaded anew; when the server refuses a request for
 * that reason `accountChanged` is set, and the guards replace the page by a notice.
 *
 * `HINT_KEY` in localStorage says only "someone signed in here"; its removal tells the other tabs of a sign-out.
 */
export type SessionUser = {
  id: number
  username: string
  role: string
  voter_id?: number
  tps_id?: number
  profile?: {
    name?: string
    faculty_name?: string
    study_program_name?: string
    cohort_year?: number
  }
}

export type SessionStatus = 'loading' | 'authenticated' | 'anonymous'

export type SessionState = {
  status: SessionStatus
  user: SessionUser | null
  /** `anonymous` without having asked the server. */
  assumed: boolean
  /** Still `loading`, but the server could not be asked; `loadSession()` tries again. */
  failed: boolean
  /** The server refused a request of this page: another account has signed in in this browser. */
  accountChanged: boolean
  /** What the voting pages report in this page's lifetime; the server's `has_voted` is the authority. */
  hasVoted: boolean
  votingStatus: VotingStatus
}

export const HINT_KEY = 'pemira.signedIn'
const RETRY_DELAYS_MS = [1000, 2000, 5000]

export const INITIAL_SESSION: SessionState = {
  status: 'loading',
  user: null,
  assumed: false,
  failed: false,
  accountChanged: false,
  hasVoted: false,
  votingStatus: 'not_started',
}

let state = INITIAL_SESSION
let loading: Promise<void> | null = null
let booted = false
/** Whose page this is; stays when the session ends, because what the page still holds stays that account's. */
let owner: number | null = null
/** Set by a sign-out: the page is being left, so nothing may redirect it elsewhere meanwhile. */
let leaving = false
const listeners = new Set<() => void>()

const set = (next: SessionState) => {
  if (next.user && owner === null) {
    owner = next.user.id
    setPageAccount(owner)
  }
  state = next
  listeners.forEach((l) => l())
}
export const getSession = () => state
export const subscribeSession = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const hint = {
  present(): boolean {
    try {
      return window.localStorage.getItem(HINT_KEY) !== null
    } catch {
      return true // storage unavailable: ask the server
    }
  },
  set() {
    try {
      window.localStorage.setItem(HINT_KEY, String(Date.now()))
    } catch {
      /* storage unavailable */
    }
  },
  clear() {
    try {
      window.localStorage.removeItem(HINT_KEY)
    } catch {
      /* storage unavailable */
    }
  },
}

const setAnonymous = () => {
  if (leaving || state.accountChanged) return
  hint.clear()
  set({ ...INITIAL_SESSION, status: 'anonymous' })
}

const setAccountChanged = () => {
  if (!leaving) set({ ...state, accountChanged: true })
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function askServer(): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      const user = await apiFetch<SessionUser>('/auth/me')
      if (!hint.present()) hint.set()
      if (leaving || state.accountChanged) return
      if (owner !== null && owner !== user.id) {
        set(INITIAL_SESSION) // out of sight until the page is gone
        return reloadPage()
      }
      set({ ...(state.user ? state : INITIAL_SESSION), status: 'authenticated', user, failed: false })
      return
    } catch (e) {
      if (isApiError(e) && e.status === 401) return setAnonymous()
      if (attempt === RETRY_DELAYS_MS.length) {
        // A known user stays signed in; otherwise the guard offers to try again.
        if (state.status !== 'authenticated') set({ ...INITIAL_SESSION, failed: true })
        return
      }
      await sleep(RETRY_DELAYS_MS[attempt])
    }
  }
}

/** Ask the server who is signed in. Calls made meanwhile share the answer. */
export function loadSession(): Promise<void> {
  if (!loading) {
    if (state.status !== 'authenticated') set(INITIAL_SESSION)
    loading = askServer().finally(() => {
      loading = null
    })
  }
  return loading
}

/** First effect of the app in the browser (src/app/providers.tsx). */
export function bootSession(): void {
  if (booted) return
  booted = true
  onSessionLost(setAnonymous)
  onAccountChanged(setAccountChanged)
  window.addEventListener('storage', (e) => {
    if (e.key !== HINT_KEY) return
    if (e.newValue === null) setAnonymous()
    else void loadSession()
  })
  if (hint.present() || areaOf(window.location.pathname)) void loadSession()
  else if (!loading) set({ ...INITIAL_SESSION, status: 'anonymous', assumed: true })
}

/**
 * Sign in. The store is not updated: the caller leaves with a full page load (`window.location.assign`), so
 * nothing a previous user or the signed-out visitor loaded (stores, the router's prefetched redirects) survives.
 */
export async function signIn(username: string, password: string): Promise<SessionUser> {
  const { user, expires_in } = await apiFetch<{ user: SessionUser; expires_in: number }>('/auth/login', {
    method: 'POST',
    json: { username, password },
  })
  leaving = false
  setAccessLifetime(expires_in)
  hint.set()
  return user
}

/**
 * Sign out: revokes the session and clears the cookies, which only the server can do, so a failure is thrown and
 * the user is still signed in. The caller leaves with a full page load (`useSignOut`).
 */
export async function signOut(): Promise<void> {
  try {
    await apiFetch('/auth/logout', { method: 'POST' })
  } catch (e) {
    if (!isApiError(e) || e.status !== 401) throw e // 401: there was no session any more
  }
  leaving = true
  setAccessLifetime(0)
  hint.clear()
  try {
    // What the pages kept, except the markers of ballots without an answer: they belong to an account, not to the tab.
    for (const name of Object.keys(window.sessionStorage)) if (!isCastMarker(name)) window.sessionStorage.removeItem(name)
  } catch {
    /* storage unavailable */
  }
}

export function updateVoting(updates: Partial<Pick<SessionState, 'hasVoted' | 'votingStatus'>>): void {
  if (state.status === 'authenticated') set({ ...state, ...updates })
}

/** Test helper. */
export function __resetSession(next: Partial<SessionState> = {}): void {
  booted = false
  leaving = false
  loading = null
  owner = null
  setPageAccount(null)
  set({ ...INITIAL_SESSION, ...next })
}
