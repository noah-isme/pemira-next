'use client'

/**
 * react-router-dom 7 compatibility layer on top of next/navigation + next/link.
 * Covers only the API surface used by the old Vite frontend:
 *   Link, Navigate, useNavigate, useParams, useLocation, useSearchParams.
 * See docs/parity/router-compat-gaps.md for what is (not) emulated.
 *
 * NOTE: any component calling useSearchParams (here or from next/navigation)
 * must sit under a <Suspense> boundary on prerendered pages, otherwise
 * `next build` fails with "Missing Suspense boundary with useSearchParams".
 */
import NextLink from 'next/link'
import {
  useParams as useNextParams,
  usePathname,
  useRouter,
  useSearchParams as useNextSearchParams,
} from 'next/navigation'
import {
  useCallback,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type AnchorHTMLAttributes,
  type MouseEvent,
  type ReactNode,
} from 'react'

/* ------------------------------------------------------------------ */
/* Navigation state store (replacement for history.state)             */
/* ------------------------------------------------------------------ */

const STATE_KEY = 'pemira.navState'

interface StoredState {
  /** pathname + search the state belongs to */
  target: string
  state: unknown
}

const listeners = new Set<() => void>()
let memoryFallback: string | null = null
let cachedRaw: string | null | undefined
let cachedParsed: StoredState | null = null

function readRaw(): string | null {
  if (typeof window === 'undefined') return null
  try {
    return window.sessionStorage.getItem(STATE_KEY)
  } catch {
    return memoryFallback
  }
}

function writeRaw(value: string | null): void {
  memoryFallback = value
  try {
    if (value === null) window.sessionStorage.removeItem(STATE_KEY)
    else window.sessionStorage.setItem(STATE_KEY, value)
  } catch {
    /* storage unavailable: memory fallback only */
  }
  listeners.forEach((l) => l())
}

function getStoredState(): StoredState | null {
  const raw = readRaw()
  if (raw === cachedRaw) return cachedParsed
  cachedRaw = raw
  try {
    cachedParsed = raw ? (JSON.parse(raw) as StoredState) : null
  } catch {
    cachedParsed = null
  }
  return cachedParsed
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Strip origin/hash so the key matches pathname + search. */
function targetKey(to: string): string {
  const withoutHash = to.split('#')[0]
  return withoutHash || '/'
}

function setNavState(to: string, state: unknown): void {
  // Like react-router, only one entry is tracked: the most recent navigation.
  if (state === undefined) {
    if (readRaw() !== null) writeRaw(null)
    return
  }
  writeRaw(JSON.stringify({ target: targetKey(to), state } satisfies StoredState))
}

/** Test helper: clear stored navigation state. */
export function __resetNavState(): void {
  memoryFallback = null
  cachedRaw = undefined
  cachedParsed = null
  try {
    window.sessionStorage.removeItem(STATE_KEY)
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ */
/* Types                                                              */
/* ------------------------------------------------------------------ */

export interface PathObject {
  pathname?: string
  search?: string
  hash?: string
}
export type To = string | PathObject

export interface NavigateOptions {
  replace?: boolean
  /** Carried through sessionStorage, readable via useLocation().state on the target. */
  state?: unknown
}

export interface NavigateFunction {
  (to: To, options?: NavigateOptions): void
  (delta: number): void
}

export interface Location<S = unknown> {
  pathname: string
  search: string
  hash: string
  state: S
  key: string
}

function toHref(to: To): string {
  if (typeof to === 'string') return to
  const search = to.search ? (to.search.startsWith('?') ? to.search : `?${to.search}`) : ''
  const hash = to.hash ? (to.hash.startsWith('#') ? to.hash : `#${to.hash}`) : ''
  return `${to.pathname ?? ''}${search}${hash}`
}

/* ------------------------------------------------------------------ */
/* Hooks                                                              */
/* ------------------------------------------------------------------ */

export function useNavigate(): NavigateFunction {
  const router = useRouter()
  return useCallback<NavigateFunction>(
    (to: To | number, options?: NavigateOptions) => {
      if (typeof to === 'number') {
        // router.back() only covers -1; other deltas go through History API.
        if (to === -1) router.back()
        else if (to === 1) router.forward()
        else if (to !== 0) window.history.go(to)
        return
      }
      const href = toHref(to)
      setNavState(href, options?.state)
      if (options?.replace) router.replace(href)
      else router.push(href)
    },
    [router],
  )
}

export function useParams<T extends Record<string, string> = Record<string, string>>(): Partial<T> {
  // next/navigation returns null only in the legacy pages router.
  return (useNextParams() ?? {}) as Partial<T>
}

export function useLocation<S = unknown>(): Location<S> {
  const pathname = usePathname() ?? '/'
  const nextParams = useNextSearchParams()
  const qs = nextParams?.toString() ?? ''
  const search = qs ? `?${qs}` : ''
  const stored = useSyncExternalStore(subscribe, getStoredState, () => null)
  const current = `${pathname}${search}`
  // State applies to the URL it was sent to; a bare-pathname target matches any query.
  const matches = stored && (stored.target === current || stored.target === pathname)
  return useMemo(
    () => ({
      pathname,
      search,
      hash: '',
      state: (matches ? stored.state : null) as S,
      key: current,
    }),
    [pathname, search, matches, stored, current],
  )
}

type SetSearchParamsArg =
  | URLSearchParams
  | string
  | Record<string, string>
  | [string, string][]
  | ((prev: URLSearchParams) => URLSearchParams | string | Record<string, string> | [string, string][])

export function useSearchParams(): [
  URLSearchParams,
  (next: SetSearchParamsArg, options?: NavigateOptions) => void,
] {
  const nextParams = useNextSearchParams()
  const pathname = usePathname() ?? '/'
  const router = useRouter()
  const qs = nextParams?.toString() ?? ''
  const searchParams = useMemo(() => new URLSearchParams(qs), [qs])
  const set = useCallback(
    (next: SetSearchParamsArg, options?: NavigateOptions) => {
      const resolved = typeof next === 'function' ? next(new URLSearchParams(qs)) : next
      const nextQs = new URLSearchParams(resolved as ConstructorParameters<typeof URLSearchParams>[0]).toString()
      const href = nextQs ? `${pathname}?${nextQs}` : pathname
      setNavState(href, options?.state)
      if (options?.replace) router.replace(href)
      else router.push(href)
    },
    [qs, pathname, router],
  )
  return [searchParams, set]
}

/* ------------------------------------------------------------------ */
/* Components                                                         */
/* ------------------------------------------------------------------ */

export interface LinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> {
  to: To
  replace?: boolean
  state?: unknown
  children?: ReactNode
}

export function Link({ to, replace, state, onClick, children, ...rest }: LinkProps) {
  const href = toHref(to)
  const handleClick = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e)
    if (!e.defaultPrevented) setNavState(href, state)
  }
  return (
    <NextLink href={href} replace={replace} onClick={handleClick} {...rest}>
      {children}
    </NextLink>
  )
}

export interface NavigateProps {
  to: To
  replace?: boolean
  state?: unknown
}

/** Declarative redirect, performed in an effect (client only), renders nothing. */
export function Navigate({ to, replace, state }: NavigateProps) {
  const navigate = useNavigate()
  const href = toHref(to)
  useEffect(() => {
    navigate(href, { replace, state })
  }, [navigate, href, replace, state])
  return null
}
