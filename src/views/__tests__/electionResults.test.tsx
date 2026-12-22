/** /hasil and the admin seal notice show every state the API can answer, and numbers only when they are published. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { PopupProvider } from '../../components/Popup'
import { ToastProvider } from '../../components/Toast'
import SealNotice from '../../components/admin/SealNotice'
import ElectionResults from '../ElectionResults'

vi.mock('next/navigation', async () => (await import('../../router/__tests__/navigationMock')).nextNavigationMock())
vi.mock('../../components/shared/PageHeader', () => ({ default: () => null }))
vi.mock('../../hooks/useVotingSession', () => ({ useVotingSession: () => ({ mahasiswa: undefined }) }))
vi.mock('../../hooks/useActiveElection', () => ({ useActiveElection: () => ({ activeElectionId: 7 }) }))

const sealedAt = '2026-06-15T07:30:00.000Z'
const base = { election_id: 7, election_name: 'Pemilu Contoh' }
const shares = (a: number, b: number) => [
  { candidate_id: 1, votes: a, percentage: (a * 100) / (a + b) },
  { candidate_id: 2, votes: b, percentage: (b * 100) / (a + b) },
]
const published = (a: number, b: number) => ({
  ...base, state: 'PUBLISHED', sealed_at: sealedAt, total_votes: a + b, channels: null,
  candidates: shares(a, b).map((share, i) => ({ ...share, number: i + 1, name: `Calon ${i + 1}` })),
  groups: [
    { key: 'TPS:2', leaves: [{ channel: 'TPS', tps_id: 2, tps_code: 'B', tps_name: 'TPS Barat' }], total_votes: 10, candidates: shares(6, 4) },
    { key: 'RESIDUAL', leaves: [{ channel: 'ONLINE', tps_id: null, tps_code: null, tps_name: null }, { channel: 'TPS', tps_id: 1, tps_code: 'A', tps_name: 'TPS Aula' }], total_votes: a + b - 10, candidates: shares(a - 6, b - 4) },
  ],
})

/** Answers by the end of the path; a function is called on each request. */
const answer = (routes: Record<string, unknown>) =>
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const hit = Object.entries(routes).find(([path]) => url.endsWith(path))!
    const value = typeof hit[1] === 'function' ? hit[1]() : hit[1]
    return value instanceof Response ? value : Response.json({ data: value })
  }))
const open = async (results: unknown) => {
  answer({ '/elections/current': { id: 7 }, '/elections/7/results': results })
  await act(async () => { render(<ElectionResults />) })
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it.each([
  ['NOT_AVAILABLE', {}, /belum tersedia/],
  ['FINALISING', {}, /sedang difinalkan/],
  ['UNAVAILABLE', {}, /hubungi panitia/],
  ['WITHHELD', { sealed_at: sealedAt, total_votes: 4 }, /terlalu sedikit/],
])('%s: says why there are no numbers', async (state, more, text) => {
  await open({ ...base, state, ...more })
  expect(screen.getByText(text)).toBeTruthy()
  expect(screen.queryByText(/PASLON/)).toBeNull()
})

it('published: the leader, the overall numbers and the stored groups', async () => {
  await open(published(20, 10))
  expect(screen.getByText('Perolehan Suara Terbanyak')).toBeTruthy()
  expect(screen.getByText(/66,67% \(20 suara\)/)).toBeTruthy()
  const rows = screen.getAllByRole('row').map((r) => [...r.children].map((cell) => cell.textContent))
  expect(rows).toEqual([['Tempat memilih', 'PASLON 01', 'PASLON 02', 'Total'], ['TPS Barat', '6', '4', '10'], ['Online + TPS Aula', '14', '6', '20']])
})

it('a tie names no winner', async () => {
  await open(published(15, 15))
  expect(screen.getByText('Perolehan Suara Seri')).toBeTruthy()
  expect(screen.queryByText('Perolehan Suara Terbanyak')).toBeNull()
})

it('asks again while the votes are being sealed, and stops once they are published', async () => {
  vi.useFakeTimers()
  let calls = 0
  await open(() => (++calls === 1 ? { ...base, state: 'FINALISING' } : published(20, 10)))
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
  expect(screen.getByText('Perolehan Suara Terbanyak')).toBeTruthy()
  await act(async () => { await vi.advanceTimersByTimeAsync(300_000) })
  expect(calls).toBe(2)
})

it('a failed read can be tried again', async () => {
  let calls = 0
  await open(() => (++calls === 1 ? Response.json({ code: 'INTERNAL_ERROR', message: 'x' }, { status: 500 }) : published(20, 10)))
  expect(screen.getByRole('alert').textContent).toContain('gagal dimuat')
  await act(async () => { fireEvent.click(screen.getByText('Coba Lagi')) })
  expect(screen.getByText('Perolehan Suara Terbanyak')).toBeTruthy()
})

const notice = async (status: object) => {
  answer({ '/admin/elections/7/seal': { election_id: 7, sealed_at: null, auto_seal_at: null, can_seal: false, alert: null, ...status } })
  await act(async () => { render(<ToastProvider><PopupProvider><SealNotice /></PopupProvider></ToastProvider>) })
}

it('the admin notice: silent before the end and when sealed; "being finalised"; the alert of a failed seal', async () => {
  for (const state of ['NOT_ENDED', 'SEALED']) {
    await notice({ state })
    expect(document.querySelector('.seal-notice')).toBeNull()
    cleanup()
  }
  await notice({ state: 'FINALISING', can_seal: true, auto_seal_at: sealedAt })
  expect(screen.getByText('Hasil sedang difinalkan')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Segel Suara Sekarang' })).toBeTruthy()
  cleanup()
  await notice({ state: 'FINALISING', can_seal: true, alert: { code: 'TURNOUT_MISMATCH', at: sealedAt, message: 'Penyegelan dibatalkan.' } })
  expect(screen.getByRole('alert').textContent).toContain('Penyegelan dibatalkan.')
})
