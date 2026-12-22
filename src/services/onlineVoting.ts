import { castMarkers } from '../state/castMarkers'
import { getSession } from '../state/session'
import { apiFetch, isApiError } from '../utils/apiClient'

const mine = () => castMarkers(getSession().user?.id)

/** Everything the server ever says about a recorded vote: that it exists, how and when. Never the choice. */
export type VoteConfirmation = { voted?: true; method: 'ONLINE' | 'TPS'; voted_at: string }

/**
 * The idempotency key of this browser tab's ballot. Kept over reloads until the outcome is settled, so a cast whose response was lost can be
 * sent again and is answered with the confirmation of the vote already recorded. It says nothing about the choice.
 */
const castKey = (electionId: number, markers = mine()): string => {
  const known = markers.get('online-cast-key', electionId)
  if (known) return known
  const key = crypto.randomUUID()
  markers.set('online-cast-key', electionId, key)
  return key
}

/**
 * Whether a cast of this tab ended without an answer that says what became of it: it may be recorded, so no other
 * choice may be offered as if it were the first (docs/tps-flow.md 9.1). Kept over reloads; names no choice.
 */
export const castOutcomeUnknown = (electionId: number): boolean => mine().get('online-cast-unknown', electionId) !== null

/** The outcome is certain: the vote is on record, or none is and none can follow. The key has done its work. */
export const settleOnlineCast = (electionId: number, markers = mine()) => {
  markers.remove('online-cast-unknown', electionId)
  markers.remove('online-cast-key', electionId)
}

/** Refusals the cast decides after looking for an earlier vote: with one of these, none is recorded. */
const NO_VOTE_RECORDED = ['ELECTION_NOT_FOUND', 'ELECTION_NOT_OPEN', 'CHANNEL_NOT_ALLOWED', 'VOTER_NOT_ELIGIBLE', 'CANDIDATE_NOT_FOUND']

export const castOnlineVote = async (electionId: number, candidateId: number): Promise<VoteConfirmation> => {
  const markers = mine() // the session can end before the answer comes
  const wasUnknown = markers.get('online-cast-unknown', electionId) !== null
  const settled = () => settleOnlineCast(electionId, markers)
  markers.set('online-cast-unknown', electionId, '1')
  try {
    const { data } = await apiFetch<{ data: VoteConfirmation }>('/voting/online/cast', {
      method: 'POST',
      headers: { 'Idempotency-Key': castKey(electionId, markers) },
      json: { election_id: electionId, candidate_id: candidateId },
    })
    settled()
    return data
  } catch (e) {
    // A 429 never says "not recorded", not even for a first cast: only that the answer has to be asked for later.
    const refused = isApiError(e) && e.status >= 400 && e.status < 500 && e.status !== 429
    // Any other refusal before the vote was looked for (401, another account) says nothing about an earlier cast.
    if (refused && (!wasUnknown || e.code === 'ALREADY_VOTED' || NO_VOTE_RECORDED.includes(e.code ?? ''))) settled()
    throw e
  }
}

/** A recorded vote as a later visit sees it; `signed`: the voter's signature is stored too, so nothing is left to do. */
export type RecordedVote = VoteConfirmation & { signed: boolean }

/** The server is deciding a cast of this voter right now: whether a vote is recorded cannot be said yet. */
export class VoteOutcomePendingError extends Error {
  constructor() {
    super('Status suara belum pasti')
    this.name = 'VoteOutcomePendingError'
  }
}

/**
 * The caller's recorded vote, or null when there is none; null is final once voting (or the check-in the vote was sent
 * for) has ended. Throws `VoteOutcomePendingError` while the server cannot say.
 */
export const fetchRecordedVote = async (electionId: number, options?: { signal?: AbortSignal }): Promise<RecordedVote | null> => {
  const { data } = await apiFetch<{ data: { has_voted: boolean; method: VoteConfirmation['method']; voted_at: string; signed: boolean; pending: boolean } }>('/voting/receipt', {
    query: { election_id: electionId },
    signal: options?.signal,
  })
  if (data.pending) throw new VoteOutcomePendingError()
  return data.has_voted ? { method: data.method, voted_at: data.voted_at, signed: data.signed } : null
}

export const submitSignature = (electionId: number, signature: string): Promise<unknown> =>
  apiFetch('/voting/online/signature', { method: 'POST', json: { election_id: electionId, signature } })

const MAX_BYTES = 50 * 1024
const MAX_WIDTH = 600

const pngBytes = (dataUrl: string) => Math.floor(((dataUrl.length - dataUrl.indexOf(',') - 1) * 3) / 4)

/** The drawn signature as a PNG data URL of at most 50 KB (the server's limit), scaled down as far as needed. */
export const signaturePng = (source: HTMLCanvasElement): string => {
  let png = ''
  for (let width = Math.min(source.width, MAX_WIDTH); width >= 50; width = Math.floor(width * 0.7)) {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = Math.max(1, Math.round((source.height * width) / source.width))
    canvas.getContext('2d')!.drawImage(source, 0, 0, canvas.width, canvas.height)
    png = canvas.toDataURL('image/png')
    if (pngBytes(png) <= MAX_BYTES) break
  }
  return png
}
