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

it('opening when the schedule has already done it: said so, and the page shows it as open', async () => {
  let status = 'DRAFT'
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/actions/open-voting')) {
      status = 'VOTING_OPEN'
      return refusal(400, 'ELECTION_ALREADY_OPENED', 'Pemilu sudah dalam status voting terbuka.')()
    }
    if (url.endsWith('/settings')) return Response.json({ data: { election: { id: 1, name: 'Pemilu', status, online_enabled: true, tps_enabled: true } } })
    return Response.json({ data: {} })
  }))
  await act(async () => { render(<ToastProvider><PopupProvider><AdminElectionSettings /></PopupProvider></ToastProvider>) })
  await click('Buka Voting Sekarang')
  await click('Buka Voting')
  expect(screen.getByText('Voting sudah terbuka sesuai jadwal.')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Tutup Voting Sekarang' })).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('with a voting schedule the button opens voting', async () => {
  const phase = { key: 'VOTING', label: 'Voting', start_at: '2026-06-15T01:00:00.000Z', end_at: '2026-06-15T09:00:00.000Z' }
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/actions/open-voting')) return Response.json({ data: { id: 1, status: 'VOTING_OPEN' } })
    if (url.endsWith('/settings')) return Response.json({ data: { election: { id: 1, name: 'Pemilu', status: 'DRAFT', online_enabled: true, tps_enabled: true }, phases: { phases: [phase] } } })
    return Response.json({ data: {} })
  }))
  await act(async () => { render(<ToastProvider><PopupProvider><AdminElectionSettings /></PopupProvider></ToastProvider>) })
  await click('Buka Voting Sekarang')
  await click('Buka Voting')
  expect(screen.getByText('Voting dibuka.')).toBeTruthy()
})

it('without a voting schedule nothing is opened, and the page says what is missing', async () => {
  const fetched = vi.fn(async (url: string) =>
    url.endsWith('/settings')
      ? Response.json({ data: { election: { id: 1, name: 'Pemilu', status: 'DRAFT', online_enabled: true, tps_enabled: true }, phases: { phases: [] } } })
      : Response.json({ data: {} }))
  vi.stubGlobal('fetch', fetched)
  await act(async () => { render(<ToastProvider><PopupProvider><AdminElectionSettings /></PopupProvider></ToastProvider>) })
  await click('Buka Voting Sekarang')
  expect(screen.getByRole('alert').textContent).toMatch(/^Jadwal Voting belum disimpan\./)
  expect(screen.queryByRole('button', { name: 'Buka Voting' })).toBeNull()
  expect(fetched.mock.calls.some(([url]) => url.includes('/actions/'))).toBe(false)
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
