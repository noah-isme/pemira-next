import { ACCOUNT_HEADER, ACCOUNT_MISMATCH } from '../config/access'
import { API_BASE_URL } from '../config/env'

/**
 * The only code in the browser that talks to `/api/v1` (plan "Client"). JSON, multipart and binary
 * requests all go through `apiFetch`; a CI check (scripts/check-api-fetch.mjs) fails on any other `fetch(`
 * in `src/`, and another (scripts/check-session-tokens.mjs) on a token passed around by hand.
 *
 * The session is in httpOnly cookies the browser attaches by itself (plan step 16). When the 15-minute access
 * token inside has expired, the request is refused with a 401 before the handler does anything, so:
 * - a request whose body can be sent again is repeated once after a refresh;
 * - an upload (multipart, Blob, stream) is preceded by a refresh unless the token is known to be fresh, and is
 *   never repeated.
 * A refresh the server refuses means the session is over: `onSessionLost` listeners are told.
 *
 * Every request names the account the page was opened by (`setPageAccount`). The server refuses it when somebody else
 * has signed in over that account in another tab, and `onAccountChanged` listeners are told.
 */

export type ApiError = {
  status: number
  code?: string
  message: string
  details?: unknown
  /** Seconds the server asked to wait (`Retry-After`), when it did. */
  retryAfter?: number
}

/** Thrown for every non-2xx response. Carries the API's `{ code, message, details }`. */
export class ApiRequestError extends Error implements ApiError {
  readonly status: number
  readonly code?: string
  readonly details?: unknown
  readonly retryAfter?: number
  constructor(e: ApiError) {
    super(e.message)
    this.name = 'ApiRequestError'
    this.status = e.status
    this.code = e.code
    this.details = e.details
    this.retryAfter = e.retryAfter
  }
}

export const isApiError = (e: unknown): e is ApiError =>
  !!e && typeof e === 'object' && typeof (e as ApiError).status === 'number' && typeof (e as ApiError).message === 'string'

type Query = Record<string, string | number | boolean | null | undefined> | URLSearchParams

export type ApiFetchOptions = {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  headers?: Record<string, string>
  /** JSON request body (sets Content-Type: application/json). */
  json?: unknown
  /** Multipart request body (the browser sets the boundary). */
  form?: FormData
  /** Any other body, sent as is (set its Content-Type in `headers`). */
  body?: BodyInit
  query?: Query
  accept?: string
  redirect?: RequestRedirect
  signal?: AbortSignal
  /** Message of the thrown error when the response carries none. */
  errorMessage?: string
}

export const apiUrl = (path: string, query?: Query): string => {
  const base = /^https?:\/\//.test(path) ? path : `${API_BASE_URL}${path}`
  if (!query) return base
  const qs = query instanceof URLSearchParams ? new URLSearchParams(query) : new URLSearchParams()
  if (!(query instanceof URLSearchParams)) {
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) qs.set(k, String(v))
  }
  const s = qs.toString()
  return s ? `${base}${base.includes('?') ? '&' : '?'}${s}` : base
}

const buildInit = (opts: ApiFetchOptions, account: number | null): RequestInit => {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) }
  if (account !== null) headers[ACCOUNT_HEADER] = String(account)
  if (opts.accept) headers.Accept = opts.accept
  let body: BodyInit | undefined
  if (opts.json !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(opts.json)
  } else if (opts.form) {
    body = opts.form
  } else if (opts.body !== undefined) {
    body = opts.body
  }
  return {
    method: opts.method ?? (body === undefined ? 'GET' : 'POST'),
    headers,
    body,
    signal: opts.signal,
    redirect: opts.redirect,
    credentials: 'same-origin',
  }
}

const isJsonType = (t: string | null) => !!t && /[/+]json\b/i.test(t)

async function errorFrom(res: Response, fallback?: string): Promise<ApiRequestError> {
  let payload: any = null
  if (isJsonType(res.headers.get('Content-Type'))) payload = await res.json().catch(() => null)
  return new ApiRequestError({
    status: res.status,
    code: payload?.error?.code || payload?.code || undefined,
    message: payload?.error?.message || payload?.message || fallback || 'Request failed',
    details: payload?.details,
    retryAfter: Number(res.headers.get('Retry-After')) || undefined,
  })
}

// -------------------------------------------------------------------------------------------- the page's account

let pageAccount: number | null = null
const changedListeners = new Set<() => void>()
/** Requests that ask or decide who is signed in, and those to other services, name no account. */
const NO_ACCOUNT = /^(https?:|\/auth\/(me|login|refresh|logout)(\?|$))/

/** Whose page this is. Set once in the life of a page (src/state/session.ts): what is on the screen stays that account's. */
export const setPageAccount = (id: number | null) => {
  pageAccount = id
}

/** Called when the server refused a request because the session is another account's than the page. */
export const onAccountChanged = (listener: () => void) => {
  changedListeners.add(listener)
  return () => {
    changedListeners.delete(listener)
  }
}

// -------------------------------------------------------------------------------------------- session refresh

/** The 401 codes of `requireAuth` that a refresh may cure; other 401s (a wrong password) are ordinary errors. */
const SESSION_CODES = new Set(['UNAUTHORIZED', 'TOKEN_EXPIRED', 'INVALID_TOKEN', 'SESSION_REVOKED'])
/** The session endpoints themselves, and URLs of other services, never trigger a refresh. */
const NO_REFRESH = /^(https?:|\/auth\/(login|refresh|logout)(\?|$))/
/** A token with less than this left is refreshed before an upload. */
const FRESH_MARGIN_MS = 60_000

type RefreshResult = 'refreshed' | 'lost' | 'unavailable'
let freshUntil = 0 // unknown after a page load: an upload then refreshes first
let refreshing: Promise<RefreshResult> | null = null
const lostListeners = new Set<() => void>()

/** The access cookie was just issued for `seconds` (sign-in), or is gone (0). */
export const setAccessLifetime = (seconds: number) => {
  freshUntil = seconds > 0 ? Date.now() + seconds * 1000 - FRESH_MARGIN_MS : 0
}

/** Called when the server says there is no session any more. */
export const onSessionLost = (listener: () => void) => {
  lostListeners.add(listener)
  return () => {
    lostListeners.delete(listener)
  }
}

async function requestRefresh(): Promise<RefreshResult> {
  let res: Response
  try {
    res = await fetch(apiUrl('/auth/refresh'), { method: 'POST', credentials: 'same-origin' })
  } catch {
    return 'unavailable'
  }
  const body = await res.json().catch(() => null)
  if (res.ok) {
    setAccessLifetime(Number(body?.expires_in) || 0)
    return 'refreshed'
  }
  if (res.status !== 401 && body?.code !== 'USER_INACTIVE') return 'unavailable'
  freshUntil = 0
  lostListeners.forEach((l) => l())
  return 'lost'
}

/** One refresh at a time per tab; tabs that refresh together are answered alike by the server's grace window. */
const refreshSession = (): Promise<RefreshResult> =>
  (refreshing ??= requestRefresh().finally(() => {
    refreshing = null
  }))

const isReplayable = (opts: ApiFetchOptions) =>
  !opts.form && (opts.body === undefined || typeof opts.body === 'string' || opts.body instanceof URLSearchParams)

/** The raw response of a successful request (status 2xx); throws `ApiRequestError` otherwise. */
export async function apiFetchResponse(path: string, opts: ApiFetchOptions = {}): Promise<Response> {
  const account = NO_ACCOUNT.test(path) ? null : pageAccount
  const send = () => fetch(apiUrl(path, opts.query), buildInit(opts, account))
  const refusal = async (res: Response) => {
    const error = await errorFrom(res, opts.errorMessage)
    // Only after the caller has the refusal: the listeners take the page away, and with it a caller that still waits.
    if (error.code === ACCOUNT_MISMATCH) setTimeout(() => changedListeners.forEach((l) => l()))
    return error
  }
  const refreshable = !NO_REFRESH.test(path)
  const replayable = isReplayable(opts)

  if (refreshable && !replayable && Date.now() >= freshUntil && (await refreshSession()) === 'lost') {
    throw new ApiRequestError({ status: 401, code: 'SESSION_ENDED', message: 'Sesi Anda telah berakhir. Silakan masuk kembali.' })
  }
  const res = await send()
  if (res.ok) return res
  const error = await refusal(res)
  if (!refreshable || res.status !== 401 || !SESSION_CODES.has(error.code ?? '')) throw error

  const refreshed = await refreshSession()
  if (refreshed !== 'refreshed' || !replayable) throw error
  const again = await send()
  if (!again.ok) throw await refusal(again)
  return again
}

/** JSON (or text, for a non-JSON body; `undefined` for 204) of a successful request. */
export async function apiFetch<T>(path: string, opts: ApiFetchOptions = {}): Promise<T> {
  const res = await apiFetchResponse(path, opts)
  if (res.status === 204) return undefined as T
  return (isJsonType(res.headers.get('Content-Type')) ? await res.json() : await res.text()) as T
}

/** A binary download (media, logos, XLSX exports). `url` is the final URL after redirects. */
export async function apiFetchBlob(path: string, opts: ApiFetchOptions = {}): Promise<{ blob: Blob; url: string; contentType: string | null }> {
  const res = await apiFetchResponse(path, opts)
  return { blob: await res.blob(), url: res.url, contentType: res.headers.get('Content-Type') }
}

/** `null` instead of an error for a 404 (a resource that may legitimately not exist). */
export async function orNullOn404<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p
  } catch (e) {
    if (isApiError(e) && e.status === 404) return null
    throw e
  }
}

// ------------------------------------------------------------------------------------------------ legacy API

export type RequestOptions = {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  headers?: Record<string, string>
  body?: unknown
  signal?: AbortSignal
}

/**
 * The SPA's original helper, kept for its 140 call sites: `body` is sent as JSON unless a Content-Type
 * header says otherwise; every request carries `Content-Type: application/json` as before.
 */
export const apiRequest = async <T>(path: string, options: RequestOptions = {}): Promise<T> => {
  const headers = { ...(options.headers ?? {}) }
  const customType = Object.keys(headers).find((k) => k.toLowerCase() === 'content-type')
  if (customType) {
    return apiFetch<T>(path, { method: options.method ?? 'GET', headers, body: options.body as BodyInit | undefined, signal: options.signal })
  }
  if (options.body === undefined) {
    return apiFetch<T>(path, { method: options.method ?? 'GET', headers: { ...headers, 'Content-Type': 'application/json' }, signal: options.signal })
  }
  return apiFetch<T>(path, { method: options.method ?? 'GET', headers, json: options.body, signal: options.signal })
}
