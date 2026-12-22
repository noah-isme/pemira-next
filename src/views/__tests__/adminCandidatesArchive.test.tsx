/** "Arsipkan" saves the status on the server and nothing else; a refusal is shown and the list keeps the old status. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { PopupProvider } from '../../components/Popup'
import { CandidateAdminProvider } from '../../hooks/useCandidateAdminStore'
import AdminCandidatesList from '../AdminCandidatesList'

vi.mock('next/navigation', async () => (await import('../../router/__tests__/navigationMock')).nextNavigationMock())
vi.mock('../../components/admin/AdminLayout', () => ({ default: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }))
vi.mock('../../hooks/useAdminAuth', () => ({ useAdminAuth: () => ({ isAdmin: true }) }))
vi.mock('../../hooks/useActiveElection', () => ({ useActiveElection: () => ({ activeElectionId: 1 }) }))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const candidate = { id: 7, election_id: 1, number: 1, name: 'Calon', vision: 'Visi', status: 'DRAFT' }

async function archive(answer: () => Response) {
  const writes: { url: string; method?: string; body: unknown }[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (!init?.method || init.method === 'GET') return Response.json({ data: { items: [candidate] } })
    writes.push({ url, method: init.method, body: JSON.parse(String(init.body)) })
    return answer()
  }))
  await act(async () => { render(<PopupProvider><CandidateAdminProvider><AdminCandidatesList /></CandidateAdminProvider></PopupProvider>) })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Arsipkan' })) })
  await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Arsipkan' }).at(-1)!) })
  return writes
}
const chip = () => document.querySelector('.status-chip')?.textContent

it('sends the status only and shows what the server saved', async () => {
  const writes = await archive(() => Response.json({ ...candidate, status: 'ARCHIVED' }))
  expect(writes).toEqual([{ url: expect.stringMatching(/\/admin\/elections\/1\/candidates\/7$/), method: 'PUT', body: { status: 'ARCHIVED' } }])
  expect(chip()).toBe('Arsip')
})

it('a refusal is shown and nothing changes', async () => {
  await archive(() => Response.json({ code: 'CANDIDATE_LOCKED', message: 'Voting sudah dibuka.' }, { status: 409 }))
  expect(screen.getByText('Voting sudah dibuka.')).toBeTruthy()
  expect(chip()).toBe('Draft')
})
