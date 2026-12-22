import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { __resetSession } from '../state/session'
import { castOnlineVote, castOutcomeUnknown, settleOnlineCast, signaturePng, submitSignature } from './onlineVoting'

const seen: { url: string; init: RequestInit }[] = []
const respond = (status: number, body: unknown) =>
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    seen.push({ url, init })
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  }))
const sentKey = (i: number) => new Headers(seen[i].init.headers).get('Idempotency-Key')

beforeEach(() => {
  sessionStorage.clear()
  __resetSession({ status: 'authenticated', user: { id: 3, username: '2000000001', role: 'STUDENT' } })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  seen.length = 0
})

describe('online voting client', () => {
  test('a retry sends the same key, another election a new one; the stored key says nothing about the choice', async () => {
    respond(500, { code: 'INTERNAL_ERROR', message: 'x' })
    await castOnlineVote(1, 2).catch(() => {})
    expect(Object.entries(sessionStorage).sort()).toEqual([['online-cast-key:3:1', sentKey(0)], ['online-cast-unknown:3:1', '1']])
    respond(200, { data: { voted: true, method: 'ONLINE', voted_at: '2026-01-01T00:00:00.000Z' } })
    expect(await castOnlineVote(1, 2)).toMatchObject({ method: 'ONLINE' })
    await castOnlineVote(2, 2)
    expect(sentKey(0)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(sentKey(1)).toBe(sentKey(0))
    expect(sentKey(2)).not.toBe(sentKey(0))
    expect(JSON.parse(String(seen[0].init.body))).toEqual({ election_id: 1, candidate_id: 2 })
    expect(new Headers(seen[0].init.headers).get('X-Expected-Account')).toBe('3')
  })

  test('nothing of a ballot stays in the browser once its outcome is settled', async () => {
    const kept = () => Object.keys(sessionStorage)
    respond(200, { data: { voted: true, method: 'ONLINE', voted_at: '2026-01-01T00:00:00.000Z' } })
    await castOnlineVote(1, 2)
    expect(kept()).toEqual([])
    for (const [status, code] of [[409, 'ALREADY_VOTED'], [400, 'ELECTION_NOT_OPEN'], [409, 'ACCOUNT_MISMATCH']] as const) {
      respond(status, { code, message: 'x' })
      await castOnlineVote(1, 2).catch(() => {})
      expect([code, kept()]).toEqual([code, []])
    }
    // Settled later, by the receipt.
    respond(500, { code: 'INTERNAL_ERROR', message: 'x' })
    await castOnlineVote(1, 2).catch(() => {})
    expect(kept()).toHaveLength(2)
    settleOnlineCast(1)
    expect(kept()).toEqual([])
  })

  test('a 429 is never "not recorded", nor does another account settle an earlier cast: the key stays', async () => {
    respond(429, { code: 'RATE_LIMITED', message: 'x' })
    await castOnlineVote(1, 2).catch(() => {})
    expect(castOutcomeUnknown(1)).toBe(true)
    respond(409, { code: 'ACCOUNT_MISMATCH', message: 'x' })
    await castOnlineVote(1, 2).catch(() => {})
    expect(castOutcomeUnknown(1)).toBe(true)
    expect(sentKey(1)).toBe(sentKey(0))
  })

  test('the signature is sent once per request', async () => {
    respond(200, { data: {} })
    await submitSignature(1, 'data:image/png;base64,AA')
    expect(JSON.parse(String(seen[0].init.body))).toEqual({ election_id: 1, signature: 'data:image/png;base64,AA' })
  })

  test('a large signature is scaled down until it fits in 50 KB', () => {
    const widths: number[] = []
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: () => {} } as never)
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function (this: HTMLCanvasElement) {
      widths.push(this.width)
      return `data:image/png;base64,${'A'.repeat(this.width * 200)}` // 150 bytes per pixel of width
    })
    const source = document.createElement('canvas')
    source.width = 1200
    source.height = 400
    const png = signaturePng(source)
    expect(widths).toEqual([600, 420, 294])
    expect(((png.length - 22) * 3) / 4).toBeLessThanOrEqual(50 * 1024)
  })
})
