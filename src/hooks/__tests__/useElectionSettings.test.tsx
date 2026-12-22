import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useElectionSettings } from '../useElectionSettings'

// The open-voting, close-voting and archive endpoints answer with the id and the new status only
// (app/api/v1/admin/elections/[electionID]/actions/*/route.ts): no online_enabled / tps_enabled.
const api = vi.hoisted(() => ({
  settings: vi.fn(),
  open: vi.fn(),
  close: vi.fn(),
  archive: vi.fn(),
}))

vi.mock('../../services/adminElection', () => ({
  fetchAdminElectionSettings: api.settings,
  openAdminElectionVoting: api.open,
  closeAdminElectionVoting: api.close,
  archiveAdminElection: api.archive,
  fetchElectionSummary: vi.fn(async () => ({ total_candidates: 1, total_voters: 1, online_voters: 1, tps_voters: 0, active_tps: 1 })),
  fetchAdminElection: vi.fn(),
  fetchElectionMode: vi.fn(),
  fetchElectionPhases: vi.fn(),
  updateAdminElection: vi.fn(),
  updateElectionMode: vi.fn(),
  updateElectionPhases: vi.fn(),
}))
vi.mock('../../services/adminBranding', () => ({
  fetchBranding: vi.fn(async () => ({})),
  fetchBrandingLogo: vi.fn(),
  uploadBrandingLogo: vi.fn(),
  deleteBrandingLogo: vi.fn(),
}))
vi.mock('../useAdminAuth', () => ({ useAdminAuth: () => ({ isAdmin: true }) }))
vi.mock('../useActiveElection', () => ({ useActiveElection: () => ({ activeElectionId: 1 }) }))

afterEach(cleanup)

const flags = [
  { name: 'both channels', online_enabled: true, tps_enabled: true, mode: 'hybrid' },
  { name: 'TPS only', online_enabled: false, tps_enabled: true, mode: 'tps' },
]

describe.each(flags)('the voting mode ($name) survives an election action', ({ online_enabled, tps_enabled, mode }) => {
  it.each([
    ['openVoting', 'open', 'CAMPAIGN', 'VOTING_OPEN', 'voting_dibuka'],
    ['closeVoting', 'close', 'VOTING_OPEN', 'VOTING_CLOSED', 'voting_ditutup'],
    ['archiveElection', 'archive', 'VOTING_CLOSED', 'ARCHIVED', 'voting_ditutup'],
  ] as const)('%s', async (method, endpoint, before, after, shown) => {
    api.settings.mockResolvedValue({
      election: { id: 1, status: before, online_enabled, tps_enabled },
      mode_settings: { online_enabled, tps_enabled },
    })
    api[endpoint].mockResolvedValue({ id: 1, status: after })

    const { result } = renderHook(() => useElectionSettings())
    await waitFor(() => expect(result.current.loading).toBe(false))
    await waitFor(() => expect(result.current.mode).toBe(mode))

    await act(async () => void (await result.current[method]()))

    expect(result.current.status).toBe(shown)
    expect(result.current.mode).toBe(mode)
  })
})

it('closing voting reports a failed seal although voting is closed', async () => {
  const seal = { state: 'FAILED', code: 'TURNOUT_MISMATCH', message: 'Penyegelan dibatalkan.' }
  api.settings.mockResolvedValue({ election: { id: 1, status: 'VOTING_OPEN', online_enabled: true, tps_enabled: true } })
  api.close.mockResolvedValue({ id: 1, status: 'VOTING_CLOSED', seal })
  const { result } = renderHook(() => useElectionSettings())
  await waitFor(() => expect(result.current.isVotingOpen).toBe(true))
  let answer: unknown
  await act(async () => void (answer = await result.current.closeVoting()))
  expect(answer).toEqual(seal)
  expect(result.current.status).toBe('voting_ditutup')
})

describe('before the server has answered', () => {
  it('shows no invented election, and nothing can be saved until the settings are read', async () => {
    let answer: (v: unknown) => void = () => {}
    api.settings.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const { result } = renderHook(() => useElectionSettings())
    expect(result.current).toMatchObject({ status: null, statusLabel: '', mode: null, lastUpdated: '-', loaded: { election: false, timeline: false }, isModeChangeDisabled: true })
    expect(Object.values(result.current.basicInfo).every((v) => v === '')).toBe(true)
    expect(result.current.timeline.every((s) => s.start === '' && s.end === '')).toBe(true)

    await act(async () =>
      answer({
        election: { id: 1, name: 'Pemira', status: 'CAMPAIGN', online_enabled: true, tps_enabled: false },
        phases: [{ key: 'VOTING', start_at: '2026-06-15T01:00:00Z', end_at: '2026-06-15T08:00:00Z' }],
      }),
    )
    await waitFor(() => expect(result.current.loaded).toEqual({ election: true, timeline: true }))
    expect(result.current).toMatchObject({ status: 'kampanye', mode: 'online' })
    expect(result.current.basicInfo.name).toBe('Pemira')
    expect(result.current.timeline.filter((s) => s.start !== '').map((s) => s.id)).toEqual(['voting_dibuka'])
  })

  it('a failed read leaves every section locked', async () => {
    const { fetchAdminElection } = await import('../../services/adminElection')
    vi.mocked(fetchAdminElection).mockRejectedValue({ status: 500, message: 'Gagal' })
    api.settings.mockRejectedValue({ status: 500, message: 'Gagal' })
    const { result } = renderHook(() => useElectionSettings())
    await waitFor(() => expect(result.current.error).toBe('Gagal'))
    expect(result.current.loaded).toEqual({ election: false, timeline: false })
  })
})
