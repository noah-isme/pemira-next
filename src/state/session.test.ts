import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { apiFetch } from '../utils/apiClient'
import { reloadPage } from '../utils/leavePage'
import { __resetSession, bootSession, getSession, HINT_KEY, loadSession, signIn, signOut } from './session'

vi.mock('../utils/leavePage', () => ({ reloadPage: vi.fn(), openPage: vi.fn() }))

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const admin = { id: 1, username: 'admin', role: 'ADMIN', profile: {} }
const refused = () => json({ code: 'UNAUTHORIZED', message: 'x' }, 401)

let answers: Record<string, () => Response | Promise<Response>>
let calls: string[]
/** The account each request named. */
let named: (string | null)[]

beforeEach(() => {
  calls = []
  named = []
  vi.mocked(reloadPage).mockClear()
  answers = { '/auth/me': () => json(admin), '/auth/refresh': refused }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const path = url.replace('/api/v1', '')
    calls.push(path)
    named.push(new Headers(init.headers).get('X-Expected-Account'))
    return answers[path]()
  }))
  window.localStorage.clear()
  window.sessionStorage.clear()
  window.history.replaceState(null, '', '/')
  __resetSession()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('boot', () => {
  test('a visitor who never signed in is anonymous on a public page without a request', () => {
    expect(getSession().status).toBe('loading')
    bootSession()
    expect(getSession()).toMatchObject({ status: 'anonymous', assumed: true })
    expect(calls).toEqual([])
  })

  test('a protected page asks the server, and is loading until it answers', async () => {
    window.history.replaceState(null, '', '/admin/kandidat')
    bootSession()
    expect(getSession().status).toBe('loading')
    await loadSession()
    expect(getSession()).toMatchObject({ status: 'authenticated', user: admin })
    expect(calls).toEqual(['/auth/me'])
    expect(window.localStorage.getItem(HINT_KEY)).not.toBeNull()
  })

  test('a leftover hint without a session: asked once, then forgotten', async () => {
    window.localStorage.setItem(HINT_KEY, '1')
    answers['/auth/me'] = refused
    bootSession()
    await loadSession()
    expect(getSession()).toMatchObject({ status: 'anonymous', assumed: false })
    expect(window.localStorage.getItem(HINT_KEY)).toBeNull()
  })
})

test('a server that cannot be asked is not a sign-out: retries, then failed, then loadSession() tries again', async () => {
  vi.useFakeTimers()
  answers['/auth/me'] = () => json({ code: 'SERVICE_UNAVAILABLE', message: 'x' }, 503)
  const first = loadSession()
  await vi.runAllTimersAsync()
  await first
  expect(getSession()).toMatchObject({ status: 'loading', failed: true })
  expect(calls).toHaveLength(4)
  answers['/auth/me'] = () => json(admin)
  await loadSession()
  expect(getSession()).toMatchObject({ status: 'authenticated', failed: false })
})

test('sign-in and sign-out leave nothing but the hint in storage', async () => {
  answers['/auth/login'] = () => json({ expires_in: 900, user: admin })
  answers['/auth/logout'] = () => json({ message: 'ok' })
  expect(await signIn('admin', 'pw')).toEqual(admin)
  expect(Object.keys(window.localStorage)).toEqual([HINT_KEY])
  expect(window.localStorage.getItem(HINT_KEY)).toMatch(/^\d+$/)
  expect(window.sessionStorage).toHaveLength(0)
  window.sessionStorage.setItem('voteData', '{}')
  await signOut()
  expect(window.localStorage).toHaveLength(0)
  expect(window.sessionStorage).toHaveLength(0)
  expect(calls).toEqual(['/auth/login', '/auth/logout'])
})

test('a sign-out the server did not carry out is an error; one without a session (401) is not', async () => {
  window.localStorage.setItem(HINT_KEY, '1')
  answers['/auth/logout'] = () => json({ code: 'SERVICE_UNAVAILABLE', message: 'x' }, 503)
  await expect(signOut()).rejects.toMatchObject({ status: 503 })
  expect(window.localStorage.getItem(HINT_KEY)).toBe('1')
  answers['/auth/logout'] = refused
  await signOut()
  expect(window.localStorage.getItem(HINT_KEY)).toBeNull()
})

test('a session refused by the server while a page is open becomes anonymous; so does a sign-out in another tab', async () => {
  bootSession()
  await loadSession()
  answers['/auth/me'] = () => json({ code: 'SESSION_REVOKED', message: 'x' }, 401)
  await loadSession()
  expect(getSession().status).toBe('anonymous')

  answers['/auth/me'] = () => json(admin)
  await loadSession()
  expect(getSession().status).toBe('authenticated')
  window.dispatchEvent(new StorageEvent('storage', { key: HINT_KEY, newValue: null }))
  expect(getSession().status).toBe('anonymous')
})

describe('the account of the page', () => {
  const other = { ...admin, id: 2, username: 'other' }
  const start = async () => {
    window.history.replaceState(null, '', '/admin')
    bootSession()
    await loadSession()
    calls = []
    named = []
  }
  const signedInElsewhere = () => window.dispatchEvent(new StorageEvent('storage', { key: HINT_KEY, newValue: '2' }))

  test('every request names it; the session requests do not', async () => {
    answers['/voting/online/cast'] = answers['/auth/logout'] = () => json({})
    await start()
    await apiFetch('/voting/online/cast', { method: 'POST' })
    await loadSession()
    await signOut()
    expect(calls).toEqual(['/voting/online/cast', '/auth/me', '/auth/logout'])
    expect(named).toEqual(['1', null, null])
  })

  test('it stays the first one while the server cannot say who is signed in, also after a refreshed session', async () => {
    vi.useFakeTimers()
    let first = true
    answers['/x'] = () => (first ? ((first = false), json({ code: 'TOKEN_EXPIRED', message: 'x' }, 401)) : json({}))
    answers['/auth/refresh'] = () => json({ expires_in: 900 })
    await start()
    answers['/auth/me'] = () => json({ code: 'SERVICE_UNAVAILABLE', message: 'x' }, 503)
    signedInElsewhere()
    await vi.runAllTimersAsync()
    expect(getSession()).toMatchObject({ status: 'authenticated', user: admin })
    calls = []
    named = []
    await apiFetch('/x', { method: 'POST' })
    expect(calls).toEqual(['/x', '/auth/refresh', '/x'])
    expect(named).toEqual(['1', null, '1'])
  })

  test('somebody else signed in: the page goes out of sight and is loaded anew', async () => {
    await start()
    answers['/auth/me'] = () => json(other)
    signedInElsewhere()
    await vi.waitFor(() => expect(reloadPage).toHaveBeenCalledOnce())
    expect(getSession()).toMatchObject({ status: 'loading', user: null })
  })

  test('the server refuses a request for it: that is kept until the page is loaded anew, whatever is answered next', async () => {
    await start()
    answers['/x'] = () => json({ code: 'ACCOUNT_MISMATCH', message: 'x' }, 409)
    await expect(apiFetch('/x', { method: 'POST' })).rejects.toMatchObject({ status: 409 })
    await vi.waitFor(() => expect(getSession().accountChanged).toBe(true))
    answers['/auth/me'] = () => json(other)
    signedInElsewhere()
    await vi.waitFor(() => expect(calls).toContain('/auth/me'))
    window.dispatchEvent(new StorageEvent('storage', { key: HINT_KEY, newValue: null }))
    expect(getSession().accountChanged).toBe(true)
    expect(reloadPage).not.toHaveBeenCalled()
  })
})
