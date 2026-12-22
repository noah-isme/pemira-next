/**
 * Two tabs, one set of cookies: this tab shows voter 1's ballot, voter 2 signs in in the other, and the checks of who is
 * signed in fail here. What voter 1 chose must not go out for voter 2.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { PopupProvider } from '../../components/Popup'
import { ToastProvider } from '../../components/Toast'
import { resetRouter } from '../../router/__tests__/navigationMock'
import AdminProtectedRoute from '../../router/AdminProtectedRoute'
import TpsPanelGuard from '../../router/TpsPanelGuard'
import ProtectedRoute from '../../router/ProtectedRoute'
import { __resetSession, bootSession, getSession, HINT_KEY } from '../../state/session'
import { candidatesUpTo } from '../../test/candidatePages'
import { PhoneServer } from '../../test/tpsPhone'
import { reloadPage } from '../../utils/leavePage'
import TPSVoting from '../TPSVoting'
import VotingOnline from '../VotingOnline'

vi.mock('next/navigation', async () => (await import('../../router/__tests__/navigationMock')).nextNavigationMock())
vi.mock('../../utils/leavePage', () => ({ reloadPage: vi.fn(), openPage: vi.fn() }))
vi.mock('../../components/dashboard/DashboardHeader', () => ({ default: () => null }))
vi.mock('../../components/dashboard/DashboardFooter', () => ({ default: () => null }))
vi.mock('react-signature-canvas', () => ({ default: () => null }))
vi.mock('../../hooks/useDashboardPemilih', () => ({
  useDashboardPemilih: () => ({ loading: false, user: null, voterStatus: null, currentStage: 'voting', election: { id: 1, status: 'VOTING_OPEN' } }),
}))

let server: PhoneServer
/** Whose cookies the browser holds, and whether the check of it is answered. */
let cookies: number
let checkable: boolean
let recordedFor: number[]

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  resetRouter()
  vi.mocked(reloadPage).mockClear()
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  cookies = 1
  checkable = true
  recordedFor = []
  server = new PhoneServer()
  server.candidates = candidatesUpTo(2)
  server.approved()
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const path = url.replace('/api/v1', '').split('?')[0]
    if (path === '/auth/me') {
      if (!checkable) throw new TypeError('Failed to fetch')
      return Response.json({ id: cookies, username: `voter${cookies}`, role: 'STUDENT' })
    }
    const named = new Headers(init.headers).get('X-Expected-Account')
    if (named ? named !== String(cookies) : (init.method ?? 'GET') !== 'GET') return Response.json({ code: 'ACCOUNT_MISMATCH', message: 'x' }, { status: 409 })
    if (path.endsWith('/cast')) {
      recordedFor.push(cookies)
      return Response.json({ data: { voted: true, method: 'ONLINE', voted_at: '2026-01-05T03:04:00.000Z' } })
    }
    return server.fetch(url, init)
  })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const enter = async (view: ReactElement) => {
  __resetSession()
  window.history.replaceState(null, '', '/voting')
  bootSession()
  await vi.waitFor(() => expect(getSession().user?.id).toBe(1))
  await act(async () => void render(<ToastProvider><PopupProvider><ProtectedRoute>{view}</ProtectedRoute></PopupProvider></ToastProvider>))
}
const click = (el: HTMLElement) => act(async () => void fireEvent.click(el))
const otherTabSignsIn = () =>
  act(async () => {
    checkable = false
    cookies = 2
    window.dispatchEvent(new StorageEvent('storage', { key: HINT_KEY, newValue: '2' }))
  })

const ways: [string, ReactElement, () => Promise<void>, string][] = [
  ['online', <VotingOnline key="o" />, async () => {
    await click(await screen.findByText('Paslon 1'))
    await click(await screen.findByRole('checkbox'))
  }, 'LANJUT KE TTD'],
  ['at a station', <TPSVoting key="t" />, async () => {
    await click((await screen.findAllByRole('radio'))[0])
    await click(screen.getByRole('button', { name: 'Lanjut ke Konfirmasi' }))
    await click(screen.getByRole('checkbox'))
  }, 'Kirim Suara'],
]

/** Only the last request was refused; about a vote sent before, nothing is denied. */
const expectNotice = () => {
  const text = screen.getByRole('alert').textContent!
  expect(text).toMatch(/Permintaan terakhir dari halaman ini ditolak karena akun lain sudah masuk/)
  expect(text).toMatch(/Jika Anda sudah mengirim suara sebelum ini, suara itu mungkin sudah tercatat\. Masuk dengan akun Anda sendiri untuk memeriksanya/)
  expect(text).not.toMatch(/tidak (diproses|tercatat|ada yang)|belum tercatat/)
}

test.each(ways)('%s: nothing is recorded, the choice is gone, and it is said plainly', async (_how, view, choose, send) => {
  await enter(view)
  await choose()
  await otherTabSignsIn()
  expect(screen.getByText(/Paslon 1/)).toBeTruthy() // the tab does not know yet
  await click(screen.getByRole('button', { name: send }))

  expect(recordedFor).toEqual([])
  expect(await screen.findByRole('heading', { name: 'Akun di browser ini sudah berganti' })).toBeTruthy()
  expectNotice()
  expect(screen.queryByText(/Paslon/)).toBeNull()
  expect(Object.keys(sessionStorage).filter((k) => k.includes('-cast-'))).toEqual([]) // nothing was sent, so nothing is open
  await click(screen.getByRole('button', { name: 'Muat ulang' }))
  expect(reloadPage).toHaveBeenCalledOnce()
})

test('at a station, the vote was recorded but its answer was lost: the refused repeat does not deny it, and the key stays for its voter', async () => {
  await enter(ways[1][1])
  await ways[1][2]()
  const others = globalThis.fetch
  let lost = false
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const answer = await others(url, init)
    if (lost || !url.endsWith('/tps/cast')) return answer
    lost = true
    throw new TypeError('Failed to fetch')
  })
  await click(screen.getByRole('button', { name: ways[1][3] }))
  expect(recordedFor).toEqual([1])
  await otherTabSignsIn()

  await screen.findByRole('heading', { name: 'Akun di browser ini sudah berganti' }, { timeout: 5000 }) // the repeat, by itself
  expectNotice()
  expect(recordedFor).toEqual([1])
  expect(Object.keys(sessionStorage).filter((k) => k.includes('-cast-'))).toEqual(['tps-cast-key:1:11'])
}, 10_000)

test.each([['the admin pages', 'ADMIN', AdminProtectedRoute], ['the panel', 'TPS_OPERATOR', TpsPanelGuard]] as const)('%s say nothing about votes', (_what, role, Guard) => {
  __resetSession({ status: 'authenticated', user: { id: 1, username: 'u', role }, accountChanged: true })
  render(<Guard>isi</Guard>)
  const text = screen.getByRole('alert').textContent!
  expect(text).toMatch(/Permintaan terakhir dari halaman ini ditolak/)
  expect(text).not.toMatch(/suara|tercatat/)
})
