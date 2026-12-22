/** The edit page of a voter sends what the admin changed, from the stored values, and nothing else. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ToastProvider } from '../../components/Toast'
import AdminDPTEdit from '../AdminDPTEdit'

vi.mock('next/navigation', async () => ({
  ...(await import('../../router/__tests__/navigationMock')).nextNavigationMock(),
  useParams: () => ({ id: '3' }),
}))
vi.mock('../../components/admin/AdminLayout', () => ({ default: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }))
vi.mock('../../hooks/useAdminAuth', () => ({ useAdminAuth: () => ({ isAdmin: true }) }))
vi.mock('../../hooks/useActiveElection', () => ({ useActiveElection: () => ({ activeElectionId: 1 }) }))

const detail = (more: object, status: object = {}) => ({
  voter_id: 3, nim: '9000000001', name: 'Dosen Contoh', faculty_name: 'Fakultas Contoh Teknik', study_program_name: '', email: 'dosen1@example.test',
  has_account: true, voter_type: 'LECTURER', election_voter_status: 'VERIFIED',
  status: { is_eligible: true, has_voted: false, voting_method: 'ONLINE', ...status }, ...more,
})
let sent: unknown[]
const open = async (body: object) => {
  sent = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') sent.push(JSON.parse(String(init.body)))
    return Response.json(init?.method === 'PATCH' ? { data: {} } : body)
  }))
  await act(async () => { render(<ToastProvider><AdminDPTEdit /></ToastProvider>) })
}
const control = (label: string) => screen.getByText((_t, el) => el?.tagName === 'LABEL' && el.textContent!.startsWith(label)).parentElement!.querySelector<HTMLInputElement>('input, select')!
const change = (label: string, value: string) => fireEvent.change(control(label), { target: { value } })
const save = () => act(async () => { fireEvent.submit(document.querySelector('form')!) })

beforeEach(() => { window.scrollTo = vi.fn() as never })
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const staff = { voter_id: 6, nim: '8000000001', name: 'Staf Contoh', faculty_name: 'Biro Contoh Umum', voter_type: 'STAFF' }

it.each([
  ['a lecturer without a department', detail({})],
  ['a staff member', detail(staff)],
  ['a staff member whose unit reads like a programme', detail({ ...staff, faculty_name: 'S1 Contoh' })],
  ['a staff member without a unit', detail({ ...staff, faculty_name: '' })],
  ['a rejected voter', detail({ election_voter_status: 'REJECTED' })],
  ['a blacklisted voter', detail({ election_voter_status: 'BLOCKED' }, { is_eligible: false })],
])('saving %s unchanged sends nothing', async (_name, body) => {
  await open(body)
  await save()
  expect(sent).toEqual([])
})

it('shows stored values, not placeholders, and lets a lecturer without a department be saved', async () => {
  await open(detail({ election_voter_status: 'REJECTED' }))
  expect([control('Departemen').value, control('Status Verifikasi').value]).toEqual(['', 'REJECTED'])
  expect(control('Departemen').required).toBe(false)
  cleanup()
  await open(detail({ ...staff, faculty_name: '' }))
  expect(control('Unit Kerja').value).toBe('')
})

it('sends only the changed fields; an emptied email is sent as empty', async () => {
  await open(detail({}))
  change('Nama Lengkap', 'Nama Baru')
  change('Email', '')
  await save()
  expect(sent).toEqual([{ name: 'Nama Baru', email: '' }])
  cleanup()
  await open(detail({}))
  change('Status Verifikasi', 'PENDING')
  change('Metode Voting', 'tps')
  await save()
  expect(sent).toEqual([{ status: 'PENDING', voting_method: 'TPS' }])
})

it('a voter who has voted: only type, status and method can be sent', async () => {
  await open(detail({}, { has_voted: true }))
  expect(control('Nama Lengkap').disabled).toBe(true)
  change('Tipe Pemilih', 'staf')
  await save()
  expect(sent).toEqual([{ voter_type: 'STAFF' }])
})

const student = { voter_type: 'STUDENT', study_program_name: 'Teknik Contoh Informatika' }

it.each([
  ['a cohort-2020 student', detail({ ...student, cohort_year: 2020 })],
  ['a student without a semester', detail(student)],
])('the browser lets %s be saved, and a name change sends only the name', async (_name, body) => {
  await open(body)
  change('Nama Lengkap', 'Nama Baru')
  // fireEvent.submit skips the browser's validation.
  expect(document.querySelector('form')!.checkValidity()).toBe(true)
  await save()
  expect(sent).toEqual([{ name: 'Nama Baru' }])
})

it('a semester above 20 is offered and kept as it is; the others stay 1 to 20', async () => {
  await open(detail({ ...student, semester: 23 }))
  const semester = control('Semester') as unknown as HTMLSelectElement
  expect(semester.value).toBe('23')
  expect([...semester.options].map((o) => o.value).filter(Boolean)).toEqual([...Array.from({ length: 20 }, (_, i) => String(i + 1)), '23'])
  change('Nama Lengkap', 'Nama Baru')
  await save()
  expect(sent).toEqual([{ name: 'Nama Baru' }])
  cleanup()
  await open(detail({ ...student, semester: 20 }))
  expect([...(control('Semester') as unknown as HTMLSelectElement).options].map((o) => o.value)).not.toContain('23')
})

it('sends the academic status only when the admin changes it', async () => {
  await open(detail({ ...student, academic_status: 'GRADUATED' }))
  expect(control('Status Akademik').value).toBe('nonaktif')
  change('Status Akademik', 'cuti')
  await save()
  expect(sent).toEqual([{ academic_status: 'ON_LEAVE' }])
})
