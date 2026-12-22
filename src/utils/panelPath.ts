import type { StationRef } from '../types/tpsPanel'

/** The address of a panel screen for one station: `tpsId` is part of every one (docs/tps-flow.md 6.2). */
export function panelPath(station: Pick<StationRef, 'tpsId'>, screen = '', query: Record<string, string | number> = {}): string {
  const params = new URLSearchParams({ tpsId: String(station.tpsId) })
  for (const [name, value] of Object.entries(query)) params.set(name, String(value))
  return `/tps-panel${screen}?${params}`
}
