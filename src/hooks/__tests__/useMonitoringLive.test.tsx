import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useMonitoringLive } from '../useMonitoringLive'

const live = vi.hoisted(() => vi.fn())
vi.mock('../../services/adminMonitoring', () => ({ fetchMonitoringLive: live }))
vi.mock('../../services/adminCandidates', () => ({ fetchAdminCandidates: vi.fn(async () => []) }))
vi.mock('../useAdminAuth', () => ({ useAdminAuth: () => ({ isAdmin: true }) }))

afterEach(cleanup)

const snapshot = (over: object) => ({
  election_id: 1,
  timestamp: '2026-06-15T02:00:00Z',
  total_votes: 0,
  participation: { total_eligible: 0, total_voted: 0, participation_pct: 0 },
  candidate_votes: {},
  results_state: 'NOT_AVAILABLE',
  tps_stats: [],
  ...over,
})
const station = (id: number, total_votes: number, pending_checkins = 0) => ({ tps_id: id, tps_name: `TPS ${id}`, total_votes, pending_checkins })

it('splits the turnout into station votes and the rest, which is online', async () => {
  live.mockResolvedValue(snapshot({ total_votes: 10, participation: { total_eligible: 40 }, tps_stats: [station(1, 3, 2), station(2, 1)] }))
  const { result } = renderHook(() => useMonitoringLive())
  await waitFor(() => expect(result.current.summary.votesIn).toBe(10))
  expect(result.current.summary).toMatchObject({ onlineVotes: 6, tpsVotes: 4, tpsTotal: 2, statusLabel: 'Voting belum berakhir' })
  expect(result.current.participationPercent).toBe(25)
  expect(result.current.tps.map((t: { note?: string }) => t.note)).toEqual(['2 menunggu verifikasi', undefined])
})

it('an empty roll is 0%, the status follows the seal, and a failed refresh is reported', async () => {
  live.mockResolvedValue(snapshot({ results_state: 'WITHHELD' }))
  const { result } = renderHook(() => useMonitoringLive())
  await waitFor(() => expect(result.current.summary.statusLabel).toBe('Suara disegel'))
  expect(result.current.participationPercent).toBe(0)
  live.mockRejectedValue({ message: 'Server sibuk' })
  await act(async () => void (await result.current.refreshNow()))
  expect(result.current.error).toBe('Server sibuk')
})
