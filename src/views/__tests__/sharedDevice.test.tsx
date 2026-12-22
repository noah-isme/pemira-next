/**
 * Two voters, one browser tab. The first sent a ballot and got no answer; however that session ended, the second is told
 * nothing about it and settles nothing of it, and the first still finds it after signing in again.
 */
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { ToastProvider } from '../../components/Toast'
import { resetRouter } from '../../router/__tests__/navigationMock'
import { castOnlineVote } from '../../services/onlineVoting'
import { castTpsVote, fetchVisit, unsettledCheckins } from '../../services/tpsVoting'
import { unansweredCastPath } from '../../services/voteOutcome'
import { __resetSession, bootSession, getSession, HINT_KEY, signIn, signOut } from '../../state/session'
import { candidatePage, candidatesUpTo } from '../../test/candidatePages'
import VotingOnline from '../VotingOnline'

vi.mock('next/navigation', async () => (await import('../../router/__tests__/navigationMock')).nextNavigationMock())
vi.mock('../../components/dashboard/DashboardHeader', () => ({ default: () => null }))
vi.mock('../../components/dashboard/DashboardFooter', () => ({ default: () => null }))
vi.mock('react-signature-canvas', () => ({ default: () => null }))
const dashboard = vi.hoisted(() => ({ loading: false, user: null, voterStatus: null, currentStage: 'voting', election: { id: 1, status: 'VOTING_OPEN' } }))
vi.mock('../../hooks/useDashboardPemilih', () => ({ useDashboardPemilih: () => dashboard }))

const account = (id: number) => ({ id, username: `voter${id}`, role: 'STUDENT' })
const refused = () => Response.json({ code: 'UNAUTHORIZED', message: 'x' }, { status: 401 })
/** Whose cookies the browser holds; null once the server has ended the session. */
let cookies: number | null
let castKeys: (string | null)[]

const tpsStatus = () => ({
  server_now: '2026-01-01T09:00:00.000Z',
  election: { id: 1, status: 'VOTING_OPEN', voting_start_at: null, voting_end_at: null, voting_open: true, tps_enabled: true },
  // The second voter has voted, which settles every key of a voter.
  voter: { eligible: true, has_voted: cookies === 2, voted_at: null, voted_method: null, voted_tps: null },
  checkin: null,
})

beforeEach(() => {
  castKeys = []
  localStorage.clear()
  sessionStorage.clear()
  resetRouter()
  __resetSession()
  Object.assign(dashboard, { currentStage: 'voting', election: { id: 1, status: 'VOTING_OPEN' } })
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const path = url.replace('/api/v1', '').split('?')[0]
    if (path === '/auth/login') {
      cookies = JSON.parse(String(init.body)).username === 'voter1' ? 1 : 2
      return Response.json({ user: account(cookies), expires_in: 900 })
    }
    if (path === '/elections/1/candidates') return candidatePage(url, candidatesUpTo(2))
    if (cookies === null) return refused()
    if (path === '/auth/logout') {
      cookies = null
      return Response.json({ message: 'ok' })
    }
    if (path === '/auth/me') return Response.json(account(cookies))
    if (path.endsWith('/cast')) {
      castKeys.push(new Headers(init.headers).get('Idempotency-Key'))
      throw new TypeError('Failed to fetch')
    }
    if (path === '/voting/receipt') return Response.json({ data: { has_voted: false, method: null, voted_at: null, signed: false, pending: false } })
    if (path === '/voting/tps/status') return Response.json({ data: tpsStatus() })
    return Response.json({ data: {} })
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** Signs in and loads the next page, as the sign-in page does. */
const enter = async (id: number) => {
  await signIn(`voter${id}`, 'pw')
  __resetSession()
  bootSession()
  await vi.waitFor(() => expect(getSession().user?.id).toBe(id))
}
const read = async () => {
  cleanup()
  await act(async () => void render(<ToastProvider><VotingOnline /></ToastProvider>))
  return document.body.textContent!
}

describe.each([
  ['the session expired or was revoked', async () => {
    cookies = null
    await fetchVisit().catch(() => {})
  }],
  ['the voter signed out in another tab', async () => {
    cookies = null
    localStorage.removeItem(HINT_KEY)
    window.dispatchEvent(new StorageEvent('storage', { key: HINT_KEY, newValue: null }))
  }],
  ['the voter signed out here', () => signOut()],
])('%s', (_how, end) => {
  test('the next voter is told of no ballot and settles none; the first finds it again, with the same keys', async () => {
    await enter(1)
    await castOnlineVote(1, 101).catch(() => {})
    await castTpsVote(7, 101).catch(() => {})
    expect(await read()).toContain('BELUM PASTI')
    cleanup()
    await end()
    expect(getSession().user === null || cookies === null).toBe(true)

    await enter(2)
    expect(unansweredCastPath(1)).toBeNull()
    expect(unsettledCheckins()).toEqual([])
    const open = await read()
    expect(open).toContain('BELUM MEMILIH')
    expect(open).not.toMatch(/BELUM PASTI|pernah mengirim suara/)
    Object.assign(dashboard, { currentStage: 'rekapitulasi', election: { id: 1, status: 'VOTING_CLOSED' } })
    const ended = await read()
    expect(ended).toContain('Voting telah ditutup')
    expect(ended).not.toMatch(/tidak sempat tercatat|Anda kirim/)
    await fetchVisit()
    // Their own ballot is theirs: new keys.
    await castOnlineVote(1, 102).catch(() => {})
    await castTpsVote(8, 102).catch(() => {})
    await signOut()

    await enter(1)
    expect(unsettledCheckins()).toEqual([7])
    expect(unansweredCastPath(1)).not.toBeNull()
    await castOnlineVote(1, 101).catch(() => {})
    await castTpsVote(7, 101).catch(() => {})
    const [online1, station1, online2, station2, online1Again, station1Again] = castKeys
    expect([online1Again, station1Again]).toEqual([online1, station1])
    expect(new Set([online1, station1, online2, station2]).size).toBe(4)
  })
})

test('an answer that comes after the session ended settles the ballot of the voter who sent it, not of the next one', async () => {
  await enter(1)
  let answer!: (r: Response) => void
  const others = vi.mocked(fetch).getMockImplementation()!
  vi.mocked(fetch).mockImplementation((url, init) => (String(url).endsWith('/tps/cast') ? new Promise((r) => (answer = r)) : others(url, init)))
  const sent = castTpsVote(7, 101)
  await vi.waitFor(() => expect(answer).toBeDefined())
  await enter(2)
  sessionStorage.setItem('tps-cast-key:2:7', 'k')
  answer(Response.json({ data: { method: 'TPS', voted_at: '2026-01-01T09:00:00.000Z' } }))
  await sent
  expect(Object.keys(sessionStorage).filter((k) => k.startsWith('tps-cast-key'))).toEqual(['tps-cast-key:2:7'])
})
