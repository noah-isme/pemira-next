/** The activation codes section of the voter list (plan step 29). */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import ActivationCodes from '../../components/admin/ActivationCodes'
import { CARDS_PER_PART } from '../../components/admin/ActivationCards'
import { PopupProvider } from '../../components/Popup'

vi.mock('qrcode.react', () => ({ QRCodeSVG: ({ value }: { value: string }) => <i data-testid="qr">{value}</i> }))

type Call = { method: string; path: string; body: Record<string, unknown> | undefined }
let calls: Call[]
let batches: object[]
let onIssue: () => Response
let live: number
let others: number
const changed = vi.fn()

const codes = (n: number) => Array.from({ length: n }, (_, i) => ({ voter_id: i + 1, identifier: `000${i}`, name: `Pemilih ${i}`, code: 'ABCDEFGH2345' }))
const issued = (n: number) =>
  Response.json({ data: { batch_id: 'b-1', expires_at: '2026-12-29T03:00:00Z', issued: n, skipped: { live_code: 4, activated: 5, inactive: 6, no_account: 7 }, skipped_other_elections: others, codes: codes(n) } }, { status: 201 })
const row = (over: object = {}) => ({ batch_id: 'b-1', issued_at: '2026-12-22T03:00:00Z', issued_by: 'admin.fixture', count: 2, live: 2, used: 0, ...over })

beforeEach(() => {
  calls = []
  batches = []
  live = 2
  others = 0
  changed.mockClear()
  onIssue = () => issued(2)
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const path = url.replace('/api/v1', '')
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ method: init.method!, path, body })
    if (path.endsWith('/revoke')) {
      if (body.confirm_count === undefined) return Response.json({ data: { count: live, other_elections: others, revoked: false } })
      if (body.confirm_count !== live) return Response.json({ code: 'COUNT_CHANGED', message: `Jumlah kode sekarang ${live}` }, { status: 409 })
      return Response.json({ data: { count: live, revoked: true } })
    }
    if (body?.count_only) return Response.json({ data: { count: 2 } })
    if (path.endsWith('/activation-codes')) return init.method === 'POST' ? onIssue() : Response.json({ data: { items: batches } })
    if (path.startsWith('/master/faculties')) return Response.json({ data: [{ code: 'FT', name: 'Teknik' }] })
    return Response.json({ data: { items: [], total_items: 2 } })
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const open = () => act(async () => void render(<PopupProvider><ActivationCodes electionId={3} onChanged={changed} /></PopupProvider>))
const click = (name: string | RegExp) => act(async () => fireEvent.click(screen.getByRole('button', { name })))
const sent = (suffix: string) => calls.filter((c) => c.method === 'POST' && c.path.endsWith(suffix)).map((c) => c.body)

it('issues for the filtered voters after a confirmation that names their number; the codes are only in memory', async () => {
  await open()
  fireEvent.change(screen.getByLabelText('Tipe pemilih untuk kode aktivasi'), { target: { value: 'STUDENT' } })
  fireEvent.change(screen.getByLabelText('Fakultas untuk kode aktivasi'), { target: { value: 'FT' } })
  fireEvent.change(screen.getByLabelText('Angkatan untuk kode aktivasi'), { target: { value: '2022' } })
  await click('Terbitkan Kode')
  expect(screen.getByText(/2 pemilih yang cocok dengan filter/)).toBeInTheDocument()
  const filter = { voter_type: 'STUDENT', faculty_code: 'FT', cohort_year: 2022 }
  expect(sent('/activation-codes')).toEqual([{ filter, count_only: true }])
  batches = [row()]
  await click('Terbitkan')
  expect(sent('/activation-codes').slice(1)).toEqual([{ filter }])
  expect(screen.getByRole('status')).toHaveTextContent('2 kode diterbitkan. Dilewati: 4 masih memegang kode, 5 sudah aktif, 6 diblokir atau nonaktif, 7 tanpa akun.')
  expect(screen.getByRole('button', { name: 'Cabut batch b-1' })).toBeEnabled()
  expect(changed).toHaveBeenCalledOnce()
  // Held codes cannot be overwritten by another issuance, and closing the tab asks first.
  expect(screen.getByRole('button', { name: 'Terbitkan Kode' })).toBeDisabled()
  const leaving = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(leaving)
  expect(leaving.defaultPrevented).toBe(true)
  expect(JSON.stringify([{ ...localStorage }, { ...sessionStorage }])).not.toContain('ABCDEFGH2345')
})

it('the cards show name, identifier, code, expiry, and a QR code whose link has the code in the fragment', async () => {
  const n = CARDS_PER_PART + 1
  onIssue = () => issued(n)
  await open()
  await click('Terbitkan Kode')
  await click('Terbitkan')
  await click('Cetak Kartu')
  const dialog = screen.getByRole('dialog', { name: 'Kartu kode aktivasi' })
  expect(dialog.parentElement).toBe(document.body)
  expect(within(dialog).getAllByRole('article')).toHaveLength(CARDS_PER_PART)
  const first = within(dialog).getAllByRole('article')[0]
  for (const text of ['Pemilih 0', '0000', 'ABCD-EFGH-2345', 'Berlaku sampai']) expect(first).toHaveTextContent(text)
  const link = new URL(within(first).getByTestId('qr').textContent!)
  expect([link.origin, link.pathname, link.search, link.hash]).toEqual([window.location.origin, '/reset-password', '', '#id=0000&code=ABCDEFGH2345'])
  fireEvent.change(within(dialog).getByLabelText(/Bagian/), { target: { value: '1' } })
  expect(within(dialog).getAllByRole('article')).toHaveLength(1)
  const print = vi.fn()
  vi.stubGlobal('print', print)
  await click('Cetak')
  expect(print).toHaveBeenCalledOnce()
})

it('a revocation shows the count first and revokes only after confirmation', async () => {
  batches = [row()]
  await open()
  await click('Cabut batch b-1')
  expect(sent('/revoke')).toEqual([{ batch_id: 'b-1' }])
  await click('Batal')
  expect(sent('/revoke')).toHaveLength(1)
  await click('Cabut batch b-1')
  await click('Cabut 2 Kode')
  expect(sent('/revoke').slice(1)).toEqual([{ batch_id: 'b-1' }, { batch_id: 'b-1', confirm_count: 2 }])
  expect(screen.getByRole('status')).toHaveTextContent('2 kode dicabut.')

  await click('Cabut Kode Sesuai Filter')
  live = 1
  await click('Cabut 2 Kode')
  expect(sent('/revoke').at(-1)).toEqual({ filter: {}, confirm_count: 2 })
  expect(screen.getByRole('alert')).toHaveTextContent('Jumlah kode sekarang 1')
})

it('a lost answer leads to the batch list, where the batch can be revoked', async () => {
  onIssue = () => {
    batches = [row()]
    throw new TypeError('network')
  }
  await open()
  expect(screen.getByText('Belum ada.')).toBeInTheDocument()
  await click('Terbitkan Kode')
  await click('Terbitkan')
  expect(screen.getByRole('alert')).toHaveTextContent('Periksa daftar batch di bawah')
  expect(screen.queryByRole('button', { name: 'Unduh CSV' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Cabut batch b-1' })).toBeEnabled()
})

it('blanks in the search box are no filter, and the page says so; spaces around a text are removed', async () => {
  await open()
  const search = screen.getByLabelText('Cari nama atau NIM untuk kode aktivasi')
  fireEvent.change(search, { target: { value: '  ' } })
  await click('Cabut Kode Sesuai Filter')
  expect(sent('/revoke')).toEqual([{ filter: {} }])
  expect(screen.getByText(/di seluruh DPT pemilu ini/)).toBeInTheDocument()
  await click('Batal')
  fireEvent.change(search, { target: { value: ' Sari ' } })
  await click('Cabut Kode Sesuai Filter')
  expect(sent('/revoke').at(-1)).toEqual({ filter: { search: 'Sari' } })
  expect(screen.getByText(/yang cocok dengan filter/)).toBeInTheDocument()
})

it('codes of another election are named before a revocation and among the skipped', async () => {
  others = 1
  await open()
  await click('Cabut Kode Sesuai Filter')
  expect(screen.getByText(/1 di antaranya diterbitkan untuk pemilu lain/)).toBeInTheDocument()
  await click('Batal')
  await click('Terbitkan Kode')
  await click('Terbitkan')
  expect(screen.getByRole('status')).toHaveTextContent('4 masih memegang kode (1 di antaranya dari pemilu lain)')
})
