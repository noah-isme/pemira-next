/** Every page with public candidates shows those of the active election, whatever the configured default (1) is. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, test, vi } from 'vitest'
import { fetchPublicCandidates } from '../../services/publicCandidates'
import { getActiveElectionId } from '../../state/activeElection'
import { candidatePage, candidatesUpTo } from '../../test/candidatePages'
import DaftarKandidat from '../DaftarKandidat'
import DetailKandidat from '../DetailKandidat'
import JadwalPemilu from '../JadwalPemilu'
import LandingPage from '../LandingPage'
import VoterCandidateDetail from '../VoterCandidateDetail'
import VoterCandidates from '../VoterCandidates'

vi.mock('next/navigation', async () => ({
  ...(await import('../../router/__tests__/navigationMock')).nextNavigationMock(),
  useParams: () => ({ id: '4' }),
}))
vi.mock('../../components/Header', () => ({ default: () => null }))
vi.mock('../../components/Footer', () => ({ default: () => null }))
vi.mock('../../hooks/useVotingSession', () => ({ useVotingSession: () => ({ session: null }) }))
vi.mock('../../hooks/useDashboardPemilih', () => ({ useDashboardPemilih: () => ({ user: null }) }))

const ACTIVE = 6
const election = { id: ACTIVE, year: 2031, name: 'Pemilu Contoh', slug: 'contoh', status: 'CAMPAIGN', online_enabled: true, tps_enabled: true }
const candidate = { id: 4, election_id: ACTIVE, number: 1, name: 'Calon Aktif', faculty_name: 'Fakultas Contoh', study_program_name: 'Prodi Contoh' }
const missing = () => Response.json({ code: 'NOT_FOUND', message: 'x' }, { status: 404 })
const broken = () => Response.json({ code: 'INTERNAL_ERROR', message: 'x' }, { status: 500 })

let routes: Record<string, (url: string) => Response>
let asked: string[]
beforeEach(() => {
  asked = []
  routes = {
    '/elections/current': () => Response.json(election),
    '/elections/6/candidates': (url) => candidatePage(url, [candidate]),
    '/elections/6/candidates/4': () => Response.json({ data: candidate }),
    // What the pages showed before: the candidates of the default election.
    '/elections/1/candidates': (url) => candidatePage(url, [{ ...candidate, name: 'Calon Lama' }]),
    '/elections/1/candidates/4': () => Response.json({ data: { ...candidate, name: 'Calon Lama' } }),
  }
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const path = url.replace('/api/v1', '').split('?')[0]
    asked.push(path)
    return (routes[path] ?? missing)(url)
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const open = (page: ReactElement) => act(async () => void render(page))
const noElection = () => {
  routes['/elections/current'] = missing
  routes['/elections'] = () => Response.json([])
}
const lists: [string, ReactElement][] = [['/kandidat', <DaftarKandidat key="a" />], ['landing', <LandingPage key="b" />], ['/dashboard/kandidat', <VoterCandidates key="c" />]]
const details: [string, ReactElement][] = [['/kandidat/detail', <DetailKandidat key="a" />], ['/dashboard/kandidat/detail', <VoterCandidateDetail key="b" />]]

describe.each([...lists, ...details])('%s', (_path, page) => {
  it('shows the candidates of the active election and asks for no other', async () => {
    expect(getActiveElectionId()).toBe(1)
    await open(page)
    expect(screen.getAllByText('Calon Aktif').length).toBeGreaterThan(0)
    expect(screen.queryByText('Calon Lama')).toBeNull()
    expect(asked.filter((path) => path.startsWith('/elections/1'))).toEqual([])
  })

  it('says that there is no active election', async () => {
    noElection()
    await open(page)
    expect(screen.getAllByText(/Belum ada pemilu aktif/i).length).toBeGreaterThan(0)
    expect(asked.filter((path) => path.includes('candidates'))).toEqual([])
  })
})

describe.each(lists)('%s', (_path, page) => {
  it('says that there are no candidates yet', async () => {
    routes['/elections/6/candidates'] = (url) => candidatePage(url, [])
    await open(page)
    expect(screen.getByText(/belum mengumumkan kandidat|Belum Ada Kandidat/)).toBeTruthy()
  })

  it('shows all twelve candidates', async () => {
    routes['/elections/6/candidates'] = (url) => candidatePage(url, candidatesUpTo(12))
    await open(page)
    expect(screen.getAllByText(/^Paslon \d+$/).map((el) => el.textContent)).toEqual(candidatesUpTo(12).map((c) => c.name))
  })

  it('a failure is not taken for an empty list', async () => {
    routes['/elections/6/candidates'] = broken
    await open(page)
    expect(screen.getByText(/gagal dimuat|Tidak dapat memuat/)).toBeTruthy()
    expect(screen.queryByText(/belum mengumumkan kandidat|Belum Ada Kandidat/)).toBeNull()
  })
})

describe.each(details)('%s', (_path, page) => {
  it('a candidate that the active election does not have is not found', async () => {
    delete routes['/elections/6/candidates/4']
    await open(page)
    expect(screen.getByText('Kandidat tidak ditemukan')).toBeTruthy()
  })

  it('only the detail fails: the basics from the list; both fail: an error that can be retried', async () => {
    routes['/elections/6/candidates/4'] = broken
    await open(page)
    expect(screen.getAllByText('Calon Aktif').length).toBeGreaterThan(0)
    expect(screen.getByText(/menampilkan data dasar/)).toBeTruthy()
    cleanup()
    const list = routes['/elections/6/candidates']
    routes['/elections/6/candidates'] = broken
    await open(page)
    expect(screen.getByText('Kandidat gagal dimuat')).toBeTruthy()
    routes['/elections/6/candidates'] = list
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Coba Lagi' })))
    expect(screen.getAllByText('Calon Aktif').length).toBeGreaterThan(0)
  })
})

test('/kandidat names the year and phase of the active election, and its own faculties', async () => {
  await open(<DaftarKandidat />)
  expect(document.querySelector('.page-meta')!.textContent).toBe('Periode 2031•Status: Masa kampanye')
  expect([...document.querySelectorAll('.filter-select')[0].querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Semua Fakultas', 'Fakultas Contoh'])
})

test('an active election without a schedule: no made-up date, and not the schedule of another election', async () => {
  routes['/elections/1/phases'] = () => Response.json({ data: { phases: [{ key: 'VOTING', label: 'Voting', start_at: '2030-01-01T00:00:00Z', end_at: '2030-01-02T00:00:00Z' }] } })
  routes['/elections/6/phases'] = () => Response.json({ data: { phases: [] } })
  await open(<LandingPage />)
  expect(screen.getByText('Jadwal voting belum ditentukan')).toBeTruthy()
  expect(document.querySelector('.countdown-grid')).toBeNull()
  cleanup()
  await open(<JadwalPemilu />)
  expect(screen.getByText('Jadwal pemilu belum ditentukan.')).toBeTruthy()
  expect(asked.filter((path) => path.startsWith('/elections/1'))).toEqual([])
})

test('the list is complete in one answer or it fails: pages are never put together', async () => {
  const requests = () => asked.filter((path) => path === '/elections/6/candidates').length
  routes['/elections/6/candidates'] = (url) => candidatePage(url, candidatesUpTo(250))
  expect((await fetchPublicCandidates(6)).map((c) => c.nomorUrut)).toEqual(candidatesUpTo(250).map((c) => c.number))
  expect(requests()).toBe(1)
  // More than one answer holds: a second page could be from another moment, one candidate published, another withdrawn.
  routes['/elections/6/candidates'] = (url) => candidatePage(url, candidatesUpTo(501))
  await expect(fetchPublicCandidates(6)).rejects.toThrow('Incomplete candidates response')
  expect(requests()).toBe(2)
  const [one] = candidatesUpTo(1)
  for (const [items, pagination] of [
    [candidatesUpTo(10), { total_items: 12 }],
    [[], { total_items: 1 }],
    [candidatesUpTo(3), { total_items: 2 }],
    [[one, one], { total_items: 2 }],
    [candidatesUpTo(3), undefined],
  ] as const) {
    routes['/elections/6/candidates'] = () => Response.json({ data: { items, pagination } })
    await expect(fetchPublicCandidates(6)).rejects.toThrow(/candidates response/)
  }
})
