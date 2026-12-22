/** The voter roll import wizard (plan step 30): what it sends, when, and what it says when an answer is missing. */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PopupProvider } from '../../components/Popup'
import AdminDPTImport from '../AdminDPTImport'

vi.mock('next/navigation', async () => (await import('../../router/__tests__/navigationMock')).nextNavigationMock())
vi.mock('../../components/admin/AdminLayout', () => ({ default: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }))
vi.mock('../../hooks/useActiveElection', () => ({ useActiveElection: () => ({ activeElectionId: 3, elections: [{ id: 3, name: 'Pemira Contoh' }] }) }))

const UPLOAD = 'https://storage.example.test/storage/v1/object/upload/sign/imports/elections/3/x.csv?token=t'
const report = (summary: object = {}, more: object = {}) => ({
  content_hash: 'h'.repeat(64),
  summary: { total_rows: 1, new_voters: 1, known_voters: 0, overwritten_voters: 0, updated_voters: 0, unchanged_voters: 0, new_accounts: 1, superseded_rows: 0, rejected_rows: 0, ...summary },
  superseded_rows: [], rejected_rows: [], reasons: {},
  warnings: { ignored_columns: [], multiline_rows: [], unknown_faculties: [], unknown_study_programs: [], voter_type_kept: [] },
  new_voters: [], overwritten_voters: [], updated_voters: [], ...more,
})

let calls: { action: string; method?: string; headers: Record<string, string>; body: unknown }[]
let answer: Record<string, () => Response>

beforeEach(() => {
  calls = []
  answer = {
    'upload-url': () => Response.json({ data: { path: 'elections/3/x.csv', upload_url: UPLOAD, method: 'PUT', content_type: 'text/csv', max_bytes: 100 } }, { status: 201 }),
    storage: () => Response.json({ Key: 'x' }),
    preview: () => Response.json({ data: report() }),
    commit: () => Response.json({ data: report() }),
  }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const action = url === UPLOAD ? 'storage' : url.replace('/api/v1/admin/elections/3/voters/import/', '')
    calls.push({ action, method: init.method, headers: init.headers as Record<string, string>, body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body })
    return answer[action]()
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const csv = (size = 10, type = 'text/csv') => new File(['x'.repeat(size)], 'dpt.csv', { type })
const click = (name: string) => act(async () => fireEvent.click(screen.getByRole('button', { name })))
const choose = (file: File) => {
  render(<PopupProvider><AdminDPTImport /></PopupProvider>)
  fireEvent.change(screen.getByLabelText('Berkas CSV'), { target: { files: [file] } })
}
const check = async (file = csv()) => {
  choose(file)
  await click('Unggah dan Periksa')
}
const actions = () => calls.map((c) => c.action)
const refuse = (status: number, code: string, message: string, headers = {}) => () => Response.json({ code, message }, { status, headers })

it('sends the file itself to storage as text/csv whatever the browser calls it, and commits the previewed hash once confirmed', async () => {
  const file = csv(10, 'application/vnd.ms-excel')
  await check(file)
  expect(actions()).toEqual(['upload-url', 'storage', 'preview'])
  expect(calls[1]).toMatchObject({ method: 'PUT', headers: { 'Content-Type': 'text/csv' } })
  expect(calls[1].body).toBe(file)
  expect(calls[2].body).toEqual({ path: 'elections/3/x.csv' })

  await click('Impor Sekarang')
  expect(screen.getByText(/Impor ke Pemira Contoh: 1 pemilih baru dan 0 pembaruan data\?/)).toBeInTheDocument()
  await click('Batal')
  expect(actions()).not.toContain('commit')
  await click('Impor Sekarang')
  await click('Ya, Impor')
  expect(calls.at(-1)).toMatchObject({ action: 'commit', body: { path: 'elections/3/x.csv', content_hash: 'h'.repeat(64) } })
  expect(screen.getByRole('heading', { name: 'Hasil Impor' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Lanjut ke Kode Aktivasi' })).toBeInTheDocument()
})

it('puts rows with line breaks and overwritten voters on the preview and in the confirmation', async () => {
  const base = report({ known_voters: 1, overwritten_voters: 1 })
  answer.preview = () => Response.json({ data: { ...base, warnings: { ...base.warnings, multiline_rows: [4, 9] },
    overwritten_voters: [{ row: 2, nim: '01', name: 'Baru', voter_type: 'STUDENT', changes: { name: ['Lama', 'Baru'], phone: [null, '08'] } }] } })
  await check()
  const multiline = screen.getByRole('region', { name: 'Baris dengan ganti baris di dalam sel' })
  expect(multiline).toHaveTextContent('2 baris memuat ganti baris')
  expect(multiline).toHaveTextContent('Baris 4, 9')
  const overwritten = screen.getByRole('region', { name: 'Data pemilih dari pemilu lain yang ditimpa' })
  expect(overwritten).toHaveTextContent('Nama: Lama → Baru')
  expect(overwritten).toHaveTextContent('Telepon: (kosong) → 08')
  await click('Impor Sekarang')
  const question = screen.getByText(/Impor ke Pemira Contoh/, { selector: '.popup-message' })
  expect(question).toHaveTextContent('Data 1 pemilih dari pemilu lain akan ditimpa.')
  expect(question).toHaveTextContent('2 baris memuat ganti baris di dalam sel.')
})

it('every rejected row can be reached, with the text of its reasons', async () => {
  const rejected_rows = Array.from({ length: 501 }, (_, i) => ({ row: i + 2, nim: `n${i}`, reasons: ['NAME_REQUIRED', 'EMAIL_INVALID'] }))
  answer.preview = () => Response.json({ data: report({ new_voters: 0, new_accounts: 0, rejected_rows: 501 }, { rejected_rows, reasons: { NAME_REQUIRED: 'name wajib diisi.', EMAIL_INVALID: 'email tidak valid.' } }) })
  await check()
  const rows = () => within(screen.getByRole('region', { name: 'Baris yang ditolak' })).getAllByRole('row')
  expect(rows()).toHaveLength(501) // the header and 500
  expect(rows()[1]).toHaveTextContent('2n0name wajib diisi.email tidak valid.')
  await click('Tampilkan lebih banyak (1 baris lagi)')
  expect(rows()).toHaveLength(502)
  // Nothing in the file can be imported.
  expect(screen.getByRole('button', { name: 'Impor Sekarang' })).toBeDisabled()
})

it('IMPORT_BUSY says so and lets the same file be sent again, as a new upload with a new preview', async () => {
  answer.commit = refuse(503, 'IMPORT_BUSY', 'Impor lain masih berjalan. Tidak ada yang diimpor.', { 'Retry-After': '30' })
  await check()
  await click('Impor Sekarang')
  await click('Ya, Impor')
  expect(screen.getByRole('alert')).toHaveTextContent('Tidak ada yang diimpor. Coba lagi setelah 30 detik.')
  calls = []
  await click('Unggah dan Periksa')
  expect(actions()).toEqual(['upload-url', 'storage', 'preview'])
  expect(screen.getByRole('heading', { name: 'Pratinjau' })).toBeInTheDocument()
  expect(screen.queryByRole('alert')).toBeNull()
})

it.each([
  ['a lost answer', () => { throw new TypeError('network') }],
  ['a server error', refuse(500, 'INTERNAL_ERROR', 'Terjadi kesalahan.')],
])('%s to the commit leaves the outcome open instead of claiming nothing was imported', async (_name, commit) => {
  answer.commit = commit as () => Response
  await check()
  await click('Impor Sekarang')
  await click('Ya, Impor')
  expect(screen.getByRole('alert')).toHaveTextContent('Hasil impor belum diketahui')
  expect(actions().filter((a) => a === 'commit')).toHaveLength(1)
  expect(screen.getByRole('button', { name: 'Unggah dan Periksa' })).toBeEnabled()
})

it('a file over the limit is not sent, and a refusal by storage or the preview is explained', async () => {
  await check(csv(101))
  expect(actions()).toEqual(['upload-url'])
  expect(screen.getByRole('alert')).toHaveTextContent('Ukuran berkas melebihi')
  cleanup()
  answer.storage = refuse(400, 'InvalidMimeType', 'mime type is not supported')
  await check()
  expect(screen.getByRole('alert')).toHaveTextContent('Berkas gagal dikirim ke penyimpanan')
  cleanup()
  answer.storage = () => Response.json({ Key: 'x' })
  answer.preview = refuse(422, 'IMPORT_HEADER', "Kolom 'cohort_year' wajib ada di CSV.")
  await check()
  expect(screen.getByRole('alert')).toHaveTextContent("Kolom 'cohort_year' wajib ada di CSV.")
  expect(screen.queryByRole('heading', { name: 'Pratinjau' })).toBeNull()
})
