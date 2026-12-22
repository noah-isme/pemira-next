/**
 * What a browser tab keeps about a ballot it sent, in sessionStorage: the idempotency key, and that no answer came.
 * Every name carries the account, because voters share devices: another voter in the same tab is told nothing about it
 * and settles nothing, and the voter it belongs to still finds it after signing in again. No entry names a choice, and
 * every entry goes once the outcome of the cast is settled.
 */
const KINDS = ['online-cast-key', 'online-cast-unknown', 'tps-cast-key'] as const
export type CastMarker = (typeof KINDS)[number]

export const isCastMarker = (name: string): boolean => KINDS.some((kind) => name.startsWith(`${kind}:`))

/** The markers of one account, by election id (online) or check-in id (station). Nothing is kept for an unknown account. */
export const castMarkers = (account: number | undefined) => {
  const nameOf = (kind: CastMarker, id: number | '') => `${kind}:${account}:${id}`
  return {
    get: (kind: CastMarker, id: number): string | null => (account === undefined ? null : sessionStorage.getItem(nameOf(kind, id))),
    set: (kind: CastMarker, id: number, value: string): void => {
      if (account !== undefined) sessionStorage.setItem(nameOf(kind, id), value)
    },
    remove: (kind: CastMarker, id: number): void => sessionStorage.removeItem(nameOf(kind, id)),
    ids: (kind: CastMarker): number[] => {
      const prefix = nameOf(kind, '')
      return Object.keys(sessionStorage).flatMap((name) => (name.startsWith(prefix) ? [Number(name.slice(prefix.length))] : []))
    },
  }
}
export type CastMarkers = ReturnType<typeof castMarkers>
