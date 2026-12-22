/** The voter's pages ask about the active election, never about the one configured in the client; and the year they name is its year. */
import fs from 'node:fs'
import path from 'node:path'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, test, vi } from 'vitest'
import Footer from '../../components/Footer'
import Header from '../../components/Header'
import { PopupProvider } from '../../components/Popup'
import { ToastProvider } from '../../components/Toast'
import { ActiveElectionProvider } from '../../hooks/useActiveElection'
import { router, resetRouter } from '../../router/__tests__/navigationMock'
import { getActiveElectionId, setActiveElectionId } from '../../state/activeElection'
import { __resetSession } from '../../state/session'
import ActivationInfo from '../ActivationInfo'
import ContactPanitia from '../ContactPanitia'
import DashboardPemilih from '../DashboardPemilihHiFi'
import Tentang from '../Tentang'
import VoterProfile from '../VoterProfile'

vi.mock('next/navigation', async () => (await import('../../router/__tests__/navigationMock')).nextNavigationMock())
vi.mock('../../components/dashboard/DashboardHeader', () => ({ default: () => null }))
vi.mock('../../components/dashboard/DashboardFooter', () => ({ default: () => null }))
vi.mock('../../components/tps/VoterQrPanel', () => ({ default: () => null }))
vi.mock('../../hooks/useAdminAuth', () => ({ useAdminAuth: () => ({ isAdmin: false, status: 'anonymous' }) }))
vi.mock('../../hooks/useVotingSession', () => {
  const session = { user: { id: 3, role: 'STUDENT' }, hasVoted: false }
  return { useVotingSession: () => ({ session, mahasiswa: null, updateSession: () => {} }) }
})

const election = { id: 6, year: 2031, name: 'Pemilu Contoh', slug: 'contoh', status: 'VOTING_OPEN', current_phase: 'VOTING', online_enabled: true, tps_enabled: true }
const profile = {
  personal_info: { voter_id: 1, voter_type: 'STUDENT', name: 'Mahasiswa Contoh', username: '2000000001' },
  voting_info: { preferred_method: 'ONLINE', has_voted: false },
  participation: { total_elections: 1, participated_elections: 0, participation_rate: 0 },
  account_info: { created_at: '2026-01-01T00:00:00Z', login_count: 1, account_status: 'ACTIVE' },
}
const notFound = () => Response.json({ code: 'NOT_FOUND', message: 'x' }, { status: 404 })
let current: () => Response
let asked: string[]

beforeEach(() => {
  asked = []
  current = () => Response.json(election)
  sessionStorage.clear()
  __resetSession({ status: 'authenticated', user: { id: 3, username: '2000000001', role: 'STUDENT' } })
  resetRouter()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const path = url.replace('/api/v1', '')
    asked.push(path)
    if (path === '/elections/current') return current()
    if (path === '/elections') return Response.json([])
    if (path === '/auth/me') return Response.json({ id: 3, username: '2000000001', role: 'STUDENT' })
    if (path.startsWith('/voters/me/elections/')) return Response.json({ data: { election_voter_id: 1, status: 'VERIFIED', voting_method: 'ONLINE', checked_in_at: null, voted_at: null } })
    if (path.endsWith('/phases')) return Response.json({ data: { phases: [] } })
    if (path.startsWith('/voters/me/complete-profile')) return Response.json({ data: profile })
    return Response.json({ data: [] })
  }))
})
afterEach(() => {
  cleanup()
  setActiveElectionId(1)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
const open = (page: ReactElement) => act(async () => void render(<PopupProvider><ToastProvider>{page}</ToastProvider></PopupProvider>))
const elections = () => [...new Set(asked.flatMap((p) => /elections\/(\d+)|election_id=(\d+)/.exec(p)?.slice(1).filter(Boolean) ?? []))]

describe('the active election is not the configured one', () => {
  it.each([['the dashboard', <DashboardPemilih key="a" />], ['the profile', <VoterProfile key="b" />]])('%s asks about the active one only', async (_page, page) => {
    expect(getActiveElectionId()).toBe(1)
    await open(page)
    expect(elections()).toEqual(['6'])
  })

  it('without an active election the profile still opens, for no election', async () => {
    current = notFound
    await open(<VoterProfile />)
    expect(asked).toContain('/voters/me/complete-profile')
    expect(elections()).toEqual([])
    expect(screen.getAllByText(/Mahasiswa Contoh/).length).toBeGreaterThan(0)
  })
})

test('the configured id is used by the admin pages only', () => {
  const root = path.resolve(__dirname, '../..')
  const users = fs
    .readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.tsx?$/.test(f) && !/__tests__|\.test\.|^(server|app\/api)\//.test(f))
    .filter((f) => /state\/activeElection'/.test(fs.readFileSync(path.join(root, f), 'utf8')))
  expect(users.filter((f) => !/^services\/admin[A-Z]\w+\.ts$/.test(f)).sort()).toEqual(['hooks/useActiveElection.tsx', 'hooks/useElectionSettings.ts'])
})

describe('a vote that was sent and never answered', () => {
  it.each([['online-cast-unknown:3:6', '1', '/voting'], ['tps-cast-key:3:11', 'k', '/voting-tps/vote']])('%s: the dashboard and the profile do not say "not voted"', async (name, value, to) => {
    sessionStorage.setItem(name, value)
    await open(<DashboardPemilih />)
    expect(screen.queryByText('BELUM MEMILIH')).toBeNull()
    expect(screen.getAllByText('BELUM PASTI').length).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('button', { name: 'Cek status suara' }))
    expect(router.push.mock.calls.map((c) => c[0])).toEqual([to])
    cleanup()
    await open(<VoterProfile />)
    expect(screen.getByText('Status suara belum pasti')).toBeTruthy()
    expect(screen.queryByText(/Belum Voting/)).toBeNull()
  })

  it('without one they do', async () => {
    await open(<DashboardPemilih />)
    expect(screen.getAllByText('BELUM MEMILIH').length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: 'Cek status suara' })).toBeNull()
  })
})

describe('years', () => {
  const pages = <ActiveElectionProvider><Header /><ActivationInfo /><Tentang /><ContactPanitia /></ActiveElectionProvider>
  const years = () => [...new Set(document.body.textContent!.match(/(?<=(UNIWA|WAHIDIYAH) ?)20\d\d/g))]

  it('the pages name the year of the active election', async () => {
    await open(pages)
    expect(document.querySelector('.header .logo-subtitle')!.textContent).toBe('2031')
    expect(years()).toEqual(['2031'])
    expect(document.body.textContent).toMatch(/PEMIRA UNIWA 2031.*WAHIDIYAH 2031/)
  })

  it('the current year without an active election, and none before that is known', async () => {
    let answer!: (r: Response) => void
    vi.mocked(fetch).mockImplementation((url) => (String(url).endsWith('/current') ? new Promise((r) => (answer = r)) : Promise.resolve(Response.json([]))))
    await open(pages)
    expect(years()).toEqual([])
    await act(async () => answer(notFound()))
    expect(years()).toEqual([String(new Date().getFullYear())])
  })

  it('the footer carries the current year', async () => {
    await open(<Footer />)
    expect(screen.getByText(/PEMIRA UNIWA\. All rights reserved/).textContent).toContain(`© ${new Date().getFullYear()} `)
  })

  it('no year is written into a page', () => {
    const COHORT_EXAMPLE = 'placeholder="2021"' // a voter's own year of entry, on the profile form
    const root = path.resolve(__dirname, '../..')
    const found = fs
      .readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((f) => /^(views|components|app|data)\/.*\.tsx?$/.test(f) && !/__tests__|\.test\./.test(f))
      .flatMap((f) => (/\b20[2-3]\d\b/.test(fs.readFileSync(path.join(root, f), 'utf8').replace(COHORT_EXAMPLE, '')) ? [f] : []))
    expect(found).toEqual([])
  })
})
