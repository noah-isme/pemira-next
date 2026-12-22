/** Closing voting from the settings page: the dialog says what follows, and a failed seal is not reported as success. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { PopupProvider } from '../../components/Popup'
import { ToastProvider } from '../../components/Toast'
import AdminElectionSettings from '../AdminElectionSettings'

vi.mock('next/navigation', async () => (await import('../../router/__tests__/navigationMock')).nextNavigationMock())
vi.mock('../../components/admin/AdminLayout', () => ({ default: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }))
vi.mock('../../components/admin/SealNotice', () => ({ default: () => null }))
vi.mock('../../hooks/useAdminAuth', () => ({ useAdminAuth: () => ({ isAdmin: true }) }))
vi.mock('../../hooks/useActiveElection', () => ({
  useActiveElection: () => ({ activeElectionId: 1, defaultElectionId: 1, elections: [], loading: false, updating: false, refresh: vi.fn(), refreshElections: vi.fn(), setActiveElection: vi.fn(), createElection: vi.fn() }),
}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it.each([
  [{ state: 'SEALED', sealed_at: '2026-06-15T07:30:00.000Z' }, /Voting berhasil ditutup/, /belum disegel/],
  [{ state: 'FAILED', code: 'TURNOUT_MISMATCH', message: 'Penyegelan dibatalkan.' }, /suara belum disegel\. Penyegelan dibatalkan\./, /Voting berhasil ditutup/],
])('the seal is %o', async (seal, shown, absent) => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/actions/close-voting')) return Response.json({ data: { id: 1, status: 'VOTING_CLOSED', seal } })
    if (url.endsWith('/settings')) return Response.json({ data: { election: { id: 1, name: 'Pemilu', status: 'VOTING_OPEN', online_enabled: true, tps_enabled: true } } })
    return Response.json({ data: {} })
  }))
  await act(async () => { render(<ToastProvider><PopupProvider><AdminElectionSettings /></PopupProvider></ToastProvider>) })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Tutup Voting Sekarang' })) })
  expect(screen.getByText(/langsung terbuka untuk umum/)).toBeTruthy()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Tutup Voting' })) })
  expect(screen.getByText(shown)).toBeTruthy()
  expect(screen.queryByText(absent)).toBeNull()
})

const failWith = async (action: string, status: string, answer: () => Response) => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith(`/actions/${action}`)) return answer()
    if (url.endsWith('/settings')) return Response.json({ data: { election: { id: 1, name: 'Pemilu', status, online_enabled: true, tps_enabled: true } } })
    return Response.json({ data: {} })
  }))
  await act(async () => { render(<ToastProvider><PopupProvider><AdminElectionSettings /></PopupProvider></ToastProvider>) })
}
const click = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })) })
const refusal = (status: number, code: string, message: string) => () => Response.json({ code, message }, { status })
const noAnswer = () => { throw new TypeError('Failed to fetch') }
const WAY_OUT = /satu atau dua menit yang lalu.*Simpan Jadwal.*muat ulang.*Segel Suara Sekarang/

it.each<[string, () => Response, RegExp[], RegExp | null]>([
  ['already closed', refusal(400, 'ELECTION_ALREADY_CLOSED', 'Pemilu sudah ditutup.'), [/^Pemilu sudah ditutup\. Muat ulang halaman ini, lalu tekan "Segel Suara Sekarang"/], /satu atau dua menit/],
  ['too many voters are sending', refusal(503, 'ELECTION_BUSY', 'Terlalu banyak pemilih.'), [/^Terlalu banyak pemilih\. Voting masih terbuka\. Coba sekali lagi/, WAY_OUT], /memeriksa apakah/],
  ['no answer', noAnswer, [/^Server tidak menjawab\. Muat ulang halaman ini untuk memeriksa/, WAY_OUT], /Voting masih terbuka\./],
  ['a timeout of the host', () => new Response('timeout', { status: 504 }), [/^Server tidak menjawab\./, WAY_OUT], null],
  ['any other refusal', refusal(409, 'ELECTION_SEALED', 'Pemilu sudah disegel.'), [/^Pemilu sudah disegel\.$/], null],
])('closing fails, %s: the reason and what to do stay on the page', async (_what, answer, shown, absent) => {
  await failWith('close-voting', 'VOTING_OPEN', answer)
  await click('Tutup Voting Sekarang')
  await click('Tutup Voting')
  const text = screen.getByRole('alert').textContent!
  for (const s of shown) expect(text).toMatch(s)
  if (absent) expect(text).not.toMatch(absent)
})

it('opening fails: the reason is shown', async () => {
  await failWith('open-voting', 'CAMPAIGN', refusal(400, 'ELECTION_NOT_IN_VOTING_PHASE', 'Pemilu belum memasuki jadwal voting.'))
  await click('Buka Voting Sekarang')
  await click('Buka Voting')
  expect(screen.getByRole('alert').textContent).toBe('Pemilu belum memasuki jadwal voting.')
})

it.each<[string, () => Response, string]>([
  ['refused', refusal(409, 'ELECTION_NOT_SEALED', 'Segel suara terlebih dahulu.'), 'Gagal mengarsipkan pemilu. Segel suara terlebih dahulu.'],
  ['no answer', noAnswer, 'Gagal mengarsipkan pemilu. Server tidak menjawab. Muat ulang halaman ini untuk memeriksa apakah perubahannya sudah berlaku.'],
])('archiving fails, %s: the reason is shown', async (_what, answer, shown) => {
  await failWith('archive', 'VOTING_CLOSED', answer)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Arsipkan/ })) })
  await click('Arsipkan')
  expect(screen.getByText(shown)).toBeTruthy()
})
