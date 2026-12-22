import { act, fireEvent, render, screen } from '@testing-library/react'
import type { ReactElement } from 'react'
import { vi } from 'vitest'
import { PopupProvider } from '../components/Popup'
import { ToastProvider } from '../components/Toast'
import type { TpsStatus, VoterCheckin } from '../services/tpsVoting'
import { candidatePage, candidatesUpTo } from './candidatePages'

/** A stand-in for the voter's endpoints whose time runs with the fake timers. */
export const START = Date.parse('2026-01-05T03:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()

export type Call = { at: number; url: string; path: string; body?: Record<string, unknown>; key: string | null }
export type Handler = (call: Call) => Response | Promise<Response>

export const refusal = (status: number, code: string, details?: unknown, headers?: HeadersInit): Response =>
  Response.json({ code, message: code, details }, { status, headers })
export const noAnswer = (): never => {
  throw new TypeError('Failed to fetch')
}

export class PhoneServer {
  calls: Call[] = []
  /** The server's clock against the phone's: the phone may be wrong. */
  readonly epoch = performance.now()
  checkin: VoterCheckin | null = null
  voter: TpsStatus['voter'] = { eligible: true, has_voted: false, voted_at: null, voted_method: null, voted_tps: null }
  election: TpsStatus['election'] = {
    id: 1,
    status: 'VOTING_OPEN',
    voting_start_at: iso(START - 3_600_000),
    voting_end_at: iso(START + 8 * 3_600_000),
    voting_open: true,
    tps_enabled: true,
  }
  /** A cast of this voter holds its lock and has not committed: only the receipt sees it. */
  deciding = false
  candidates = candidatesUpTo(2)
  handlers: Record<string, Handler> = {}

  now = () => START + (performance.now() - this.epoch)
  at = (path: string) => this.calls.filter((c) => c.path === path)
  polls = () => this.at('/voting/tps/status')

  pending(ageMs = 0) {
    const created = this.now() - ageMs
    this.checkin = {
      id: 11,
      status: 'PENDING',
      source: 'STATION_QR',
      tps: { id: 1, code: 'TPS-01', name: 'Aula Utama' },
      created_at: iso(created),
      expires_at: iso(created + 600_000),
      approved_at: null,
      ended_at: null,
      rejection_reason: null,
    }
  }
  approved(ageMs = 0) {
    this.pending(ageMs)
    const at = this.now() - ageMs
    Object.assign(this.checkin!, { status: 'APPROVED', approved_at: iso(at), expires_at: iso(at + 900_000) })
  }
  end(status: 'REJECTED' | 'CANCELLED' | 'EXPIRED', reason: string | null = null) {
    Object.assign(this.checkin!, { status, ended_at: iso(this.now()), rejection_reason: reason })
  }
  close() {
    Object.assign(this.election, { status: 'VOTING_CLOSED', voting_open: false })
    if (this.checkin) this.end('EXPIRED')
  }
  voted(method: 'TPS' | 'ONLINE' = 'TPS') {
    this.voter = { eligible: true, has_voted: true, voted_at: iso(this.now()), voted_method: method, voted_tps: method === 'TPS' ? { id: 1, name: 'Aula Utama' } : null }
    if (this.checkin && method === 'TPS') this.checkin.status = 'USED'
  }
  confirmation = () =>
    Response.json({ data: { voted: true, method: this.voter.voted_method, voted_at: this.voter.voted_at, tps: this.voter.voted_tps } })

  private readonly defaults: Record<string, Handler> = {
    '/voting/tps/status': () => {
      if (this.checkin && ['PENDING', 'APPROVED'].includes(this.checkin.status) && Date.parse(this.checkin.expires_at) <= this.now()) this.end('EXPIRED')
      return Response.json({ data: { server_now: iso(this.now()), election: this.election, voter: this.voter, checkin: this.checkin } })
    },
    '/tps/checkin/scan': () => {
      this.pending()
      return Response.json({ data: { created: true, checkin: this.checkin } }, { status: 201 })
    },
    '/tps/checkin/cancel': () => {
      this.end('CANCELLED')
      return Response.json({ data: { checkin: this.checkin } })
    },
    '/voting/tps/cast': () => {
      if (!this.voter.has_voted) this.voted()
      return this.confirmation()
    },
    '/voting/receipt': () => {
      const { has_voted, voted_at, voted_method } = this.voter
      return Response.json({ data: { has_voted, method: voted_method, voted_at, signed: false, pending: this.deciding } })
    },
    '/elections/1/candidates': ({ url }) => candidatePage(url, this.candidates),
    '/voters/me/tps/qr': () =>
      Response.json({
        data: { election_id: 1, payload: `PEMIRA|V1|${this.now()}`, issued_at: iso(this.now()), expires_at: iso(this.now() + 120_000), refresh_after_seconds: 90, server_now: iso(this.now()) },
      }),
    '/voters/me/tps/qr/rotate': () => Response.json({ data: { rotated_at: iso(this.now()) } }),
  }

  fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const path = url.replace('/api/v1', '').split('?')[0]
    const call: Call = {
      at: Math.round(performance.now() - this.epoch),
      url,
      path,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
      key: new Headers(init.headers).get('Idempotency-Key'),
    }
    this.calls.push(call)
    const handler = this.handlers[path] ?? this.defaults[path]
    if (!handler) throw new Error(`unexpected request ${url}`)
    return handler(call)
  }
}

export const setHidden = (hidden: boolean) =>
  act(async () => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
    document.dispatchEvent(new Event('visibilitychange'))
  })

export const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
export const open = async (view: ReactElement) => {
  const result = render(
    <ToastProvider>
      <PopupProvider>{view}</PopupProvider>
    </ToastProvider>,
  )
  await pass(0)
  return result
}
export const click = async (name: string | RegExp, role = 'button') => {
  await act(async () => void fireEvent.click(screen.getByRole(role, { name })))
  await pass(0)
}
export const setOnline = (online: boolean) =>
  act(async () => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: online })
    window.dispatchEvent(new Event(online ? 'online' : 'offline'))
  })

/** The reader of @zxing/library with its camera under the test's control. */
export class FakeReader {
  static started: FakeReader[] = []
  emit: (text: string) => void = () => {}
  resets = 0
  constructor(readonly every: number) {
    FakeReader.started.push(this)
  }
  async decodeFromStream(_stream: MediaStream, _video: HTMLVideoElement, callback: (result: { getText: () => string } | null) => void) {
    this.emit = (text) => callback({ getText: () => text })
  }
  reset() {
    this.resets += 1
  }
  static get last(): FakeReader {
    return FakeReader.started[FakeReader.started.length - 1]
  }
}

export function installCamera(permission: 'granted' | 'prompt' | 'unsupported' = 'prompt') {
  FakeReader.started = []
  const tracks: { stop: ReturnType<typeof vi.fn>; getCapabilities: () => object }[] = []
  const getUserMedia = vi.fn(async (_constraints: MediaStreamConstraints) => {
    const track = { stop: vi.fn(), getCapabilities: () => ({}) }
    tracks.push(track)
    return { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream
  })
  const enumerateDevices = vi.fn(async () => [])
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia, enumerateDevices } })
  Object.defineProperty(navigator, 'permissions', {
    configurable: true,
    value: permission === 'unsupported' ? undefined : { query: async () => ({ state: permission }) },
  })
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true })
  return { getUserMedia, enumerateDevices, tracks }
}
