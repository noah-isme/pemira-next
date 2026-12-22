/** The voter detail page shows what is on record, and says so when there is nothing. */
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { mapDptItems } from '../../services/adminDpt'
import AdminDPTDetail from '../AdminDPTDetail'

vi.mock('next/navigation', async () => ({
  ...(await import('../../router/__tests__/navigationMock')).nextNavigationMock(),
  useParams: () => ({ id: '3' }),
}))
vi.mock('../../components/admin/AdminLayout', () => ({ default: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }))
vi.mock('../../components/admin/VoterCodeCard', () => ({ default: () => null }))
vi.mock('../../hooks/useAdminAuth', () => ({ useAdminAuth: () => ({ isAdmin: true }) }))
vi.mock('../../hooks/useDPTAdminStore', () => ({ useDPTAdminStore: () => ({ voters: [] }) }))

const student = { voter_id: 3, nim: '2000000003', name: 'Mahasiswa Contoh', voter_type: 'STUDENT', status: { is_eligible: true, has_voted: false } }
const open = async (voter: object) => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(voter)))
  await act(async () => { render(<AdminDPTDetail />) })
}
const email = () => screen.getByText('Email:').parentElement!.textContent

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it.each([['empty', { email: '' }], ['missing', {}]])('an %s email: says that none is recorded, invents none', async (_what, more) => {
  await open({ ...student, ...more })
  expect(email()).toBe('Email: Belum ada email tercatat')
  expect(document.body.textContent).not.toContain('@')
})

it('a recorded email is shown as it is', async () => {
  await open({ ...student, email: 'contoh@example.test' })
  expect(email()).toBe('Email: contoh@example.test')
})

it('a staff member without a unit and a vote without a time get neither from somewhere else', () => {
  const staff = { ...student, voter_type: 'STAFF', faculty_name: '', status: { is_eligible: true, has_voted: true }, updated_at: '2026-01-05T03:04:00.000Z' }
  const [entry] = mapDptItems([staff as never])
  expect(entry).toMatchObject({ fakultas: '-', prodi: '-', statusSuara: 'sudah' })
  expect(entry.waktuVoting).toBeUndefined()
})
