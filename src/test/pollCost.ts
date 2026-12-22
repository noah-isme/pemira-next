import { PANEL_POLL, PHONE_POLL } from '../config/polling'

/** The assumptions of docs/tps-flow.md 8.4. */
export const STATION_HOUR = { voters: 60, waitMs: 120_000, budget: 4000 }

/** Function invocations of one station in one hour, from the intervals the app really uses. */
export function ordersPerHour({ operators }: { operators: number }) {
  const { voters, waitMs } = STATION_HOUR
  const fast = PHONE_POLL.fastForMs / PHONE_POLL.fastMs
  const slow = (waitMs - PHONE_POLL.fastForMs) / PHONE_POLL.slowMs
  // The scan; loading the entry, scanner, validate, ballot and success screens; the cast. Candidates come from the CDN.
  const phone = voters * (1 + Math.ceil(fast + slow) + 5 + 1)

  const hour = 3_600_000
  const overview = 2 * Math.ceil(hour / PANEL_POLL.overviewMs)
  const history = 20
  // Per voter: approve, its refetch, and the refetch of the finished visits after the cast.
  const panel = Math.ceil(hour / PANEL_POLL.busyMs) + overview + history
  return { phone, panel, total: phone + operators * panel + voters * 3 }
}
