// The rules of docs/tps-flow.md section 11 for the voter's phone, under their names there.
import { cleanup, fireEvent, screen } from '@testing-library/react'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import nextConfig from '../../../next.config'
import { BACKOFF_JITTER, PHONE_POLL, RETRY_DELAYS_MS } from '../../config/polling'
import { CAST_LIMIT_PER_VOTER } from '../../config/voting'
import { resetRouter, router } from '../../router/__tests__/navigationMock'
import { candidatesUpTo } from '../../test/candidatePages'
import { importGraph } from '../../test/importGraph'
import { ordersPerHour, STATION_HOUR } from '../../test/pollCost'
import { FakeReader, PhoneServer, click, installCamera, noAnswer, open, pass, refusal, setHidden, setOnline } from '../../test/tpsPhone'
import { __resetSession } from '../../state/session'
import { openCameraPage } from '../../utils/cameraPage'
import VoterQrPanel from '../../components/tps/VoterQrPanel'
import TPSScanner from '../TPSScanner'
import TPSSuccess from '../TPSSuccess'
import TPSValidation from '../TPSValidation'
import TPSVoting from '../TPSVoting'
import VotingTPS from '../VotingTPS'

vi.mock('next/navigation', async () => (await import('../../router/__tests__/navigationMock')).nextNavigationMock())
vi.mock('@zxing/library', async () => ({ BrowserQRCodeReader: (await import('../../test/tpsPhone')).FakeReader }))
vi.mock('../../utils/cameraPage', () => ({ openCameraPage: vi.fn(), cameraBlockedByPage: () => false }))
const signOut = vi.hoisted(() => vi.fn())
vi.mock('../../hooks/useSignOut', () => ({ useSignOut: () => signOut }))
vi.mock('../../hooks/useVotingSession', () => ({ useVotingSession: () => ({ session: {}, mahasiswa: { nama: 'Ani', nim: '1' } }) }))

const S1 = 'PEMIRA|S1|1|abc'
let server: PhoneServer

beforeEach(() => {
  vi.useFakeTimers()
  sessionStorage.clear()
  __resetSession({ status: 'authenticated', user: { id: 3, username: '2000000001', role: 'STUDENT' } })
  resetRouter()
  vi.mocked(openCameraPage).mockReset()
  signOut.mockReset()
  server = new PhoneServer()
  vi.stubGlobal('fetch', server.fetch)
  vi.spyOn(Math, 'random').mockReturnValue(0.5) // no jitter
  Object.defineProperty(document, 'hidden', { configurable: true, value: false })
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const alertText = () => screen.getByRole('alert').textContent
const wentTo = () => [...router.replace.mock.calls, ...router.push.mock.calls].map((c) => c[0])
const gaps = (calls: { at: number }[]) => calls.slice(1).map((c, i) => c.at - calls[i].at)
const PENDING_EXPIRED = 'Permintaan check-in kedaluwarsa (10 menit). Pindai QR TPS lagi atau tunjukkan QR Anda ke petugas.'
const APPROVED_EXPIRED = 'Waktu memilih habis (15 menit). Suara Anda belum tercatat. Minta petugas check-in ulang.'
const CLOSED = 'Pemungutan suara telah ditutup. Suara Anda tidak tercatat.'

const choose = async (n: number) => {
  fireEvent.click(screen.getByRole('radio', { name: new RegExp(`Paslon ${n}`) }))
  await click('Lanjut ke Konfirmasi')
  fireEvent.click(screen.getByRole('checkbox'))
}
const ballot = async () => {
  server.approved()
  await open(<TPSVoting />)
}

describe('what ended a check-in', () => {
  test('tps.rule.phone.pending-expired-screen', async () => {
    server.pending(595_000)
    await open(<TPSValidation />)
    expect(screen.getByText('Menunggu persetujuan petugas')).toBeTruthy()
    await pass(6000)
    expect(alertText()).toContain(PENDING_EXPIRED)
    cleanup() // a reload
    await open(<TPSValidation />)
    expect(alertText()).toContain(PENDING_EXPIRED)
    await click('Check-in lagi')
    expect(openCameraPage).toHaveBeenCalledWith('/voting-tps/scanner')
  })

  test('tps.rule.phone.approved-expired-screen', async () => {
    server.approved(895_000)
    await open(<TPSVoting />)
    await choose(1)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Kirim Suara' }).disabled).toBe(false)
    server.handlers['/voting/tps/status'] = noAnswer // the zero of the countdown alone
    await pass(6000)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Kirim Suara' }).disabled).toBe(true)
    expect(screen.getByText(APPROVED_EXPIRED)).toBeTruthy()
    server.handlers = {}
    await pass(PHONE_POLL.maxBackoffMs)
    expect(alertText()).toContain(APPROVED_EXPIRED)
    expect(screen.queryByRole('button', { name: 'Kirim Suara' })).toBeNull()

    cleanup()
    await ballot()
    await choose(1)
    server.handlers['/voting/tps/cast'] = () => refusal(409, 'CHECKIN_EXPIRED')
    await click('Kirim Suara')
    expect(alertText()).toContain(APPROVED_EXPIRED)
    expect(sessionStorage).toHaveLength(0)
  })

  test('tps.rule.phone.closed-while-approved-screen', async () => {
    server.pending()
    await open(<TPSValidation />)
    server.close()
    await pass(3000)
    expect(alertText()).toContain(CLOSED)
    expect(screen.queryByRole('button', { name: 'Check-in lagi' })).toBeNull()
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Kembali ke Dashboard'])

    cleanup()
    server = new PhoneServer()
    vi.stubGlobal('fetch', server.fetch)
    await ballot()
    await choose(2)
    server.handlers['/voting/tps/cast'] = () => refusal(409, 'VOTING_CLOSED')
    await click('Kirim Suara')
    expect(alertText()).toContain(CLOSED)
    expect(wentTo()).toEqual([])
  })

  test('a rejection shows the reason, a cancellation by the station who did it, each with what to do next', async () => {
    server.pending()
    await open(<TPSValidation />)
    server.end('REJECTED', 'Kartu tidak sesuai')
    await pass(3000)
    expect(alertText()).toContain('Kartu tidak sesuai')
    expect(screen.getByRole('button', { name: 'Check-in lagi' })).toBeTruthy()
    cleanup()
    server.pending()
    await open(<TPSValidation />)
    server.end('CANCELLED')
    await pass(3000)
    expect(alertText()).toContain('Check-in dibatalkan petugas.')
    expect(screen.getByRole('button', { name: 'Check-in lagi' })).toBeTruthy()
    cleanup() // after a reload nobody can tell who cancelled
    await open(<TPSValidation />)
    expect(alertText()).not.toContain('petugas.')
  })

  test('a check-in cancelled while the ballot is open: the cast is refused and the screen says why', async () => {
    await ballot()
    await choose(1)
    server.end('CANCELLED')
    server.handlers['/voting/tps/cast'] = () => refusal(409, 'CHECKIN_REQUIRED')
    await click('Kirim Suara')
    expect(alertText()).toContain('Check-in dibatalkan petugas.')
  })

  test('tps.rule.phone.cancel-button', async () => {
    for (const [View, state, label] of [[TPSValidation, 'pending', 'Batalkan'], [TPSVoting, 'approved', 'Batalkan check-in']] as const) {
      server[state]()
      await open(<View />)
      await click(label)
      expect(server.at('/tps/checkin/cancel')).toHaveLength(0) // asks first
      await click('Ya, batalkan')
      expect(server.at('/tps/checkin/cancel').map((c) => c.body)).toEqual([{ checkin_id: 11 }])
      expect(alertText()).toContain('Anda membatalkan check-in ini.')
      expect(screen.getByRole('button', { name: 'Check-in lagi' })).toBeTruthy()
      cleanup()
      server.calls = []
    }
  })
})

test('tps.rule.phone.countdown-uses-server-clock', async () => {
  vi.setSystemTime(START_PHONE_WRONG())
  server.pending(60_000)
  await open(<TPSValidation />)
  expect(screen.getByRole('timer').textContent).toBe('9:00')
  await pass(10_000)
  expect(screen.getByRole('timer').textContent).toBe('8:50')
})
/** Five minutes ahead of the server. */
const START_PHONE_WRONG = () => new Date(server.now() + 5 * 60_000)

describe('polling', () => {
  test('tps.rule.phone.poll-cadence', async () => {
    server.pending()
    await open(<TPSValidation />)
    await pass(60_000)
    const waits = gaps(server.polls())
    expect(new Set(waits.slice(0, 10))).toEqual(new Set([3000]))
    expect(new Set(waits.slice(10))).toEqual(new Set([5000]))

    await setHidden(true)
    const before = server.polls().length
    await pass(120_000)
    expect(server.polls()).toHaveLength(before)
    await setHidden(false)
    expect(server.polls()).toHaveLength(before + 1)

    server.end('REJECTED', 'x')
    await pass(5000)
    const ended = server.polls().length
    await pass(120_000)
    await setHidden(true)
    await setHidden(false)
    expect(server.polls()).toHaveLength(ended)

    cleanup()
    server.calls = []
    await ballot()
    await pass(120_000)
    expect(server.polls()).toHaveLength(1)
  })

  test('tps.rule.phone.poll-backoff', async () => {
    server.pending(60_000)
    server.handlers['/voting/tps/status'] = () => refusal(500, 'INTERNAL_ERROR')
    await open(<TPSValidation />)
    await pass(105_000)
    expect(gaps(server.polls()).slice(0, 5)).toEqual([6000, 12_000, 24_000, 30_000, 30_000])

    server.handlers = {}
    await pass(30_000)
    server.calls = []
    await pass(10_000)
    expect(gaps(server.polls()).every((g) => g === 5000)).toBe(true)

    for (const random of [0, 1]) {
      server.calls = []
      vi.mocked(Math.random).mockReturnValue(random)
      server.handlers['/voting/tps/status'] = noAnswer
      await pass(20_000)
      expect(gaps(server.polls())[0]).toBe(10_000 * (1 + (random ? BACKOFF_JITTER : -BACKOFF_JITTER)))
      server.handlers = {}
      await pass(60_000)
    }

    server.handlers['/voting/tps/status'] = () => refusal(503, 'SERVICE_UNAVAILABLE', undefined, { 'Retry-After': '45' })
    server.calls = []
    await pass(55_000)
    expect(gaps(server.polls())[0]).toBe(45_000)
  })

  test('tps.rule.phone.poll-cost-budget', () => {
    const { total, phone } = ordersPerHour({ operators: 2 })
    expect(phone).toBeGreaterThan(STATION_HOUR.voters * 10)
    expect(total).toBeLessThanOrEqual(STATION_HOUR.budget)
  })

  test('tps.rule.phone.offline-keeps-state', async () => {
    server.pending()
    await open(<TPSValidation />)
    server.handlers['/voting/tps/status'] = noAnswer
    await pass(4000)
    expect(screen.getByText('Koneksi terputus, mencoba lagi...')).toBeTruthy()
    expect(screen.getByText('Aula Utama (TPS-01)')).toBeTruthy()
    const before = screen.getByRole('timer').textContent
    await pass(10_000)
    expect(screen.getByRole('timer').textContent).not.toBe(before)
    expect(wentTo()).toEqual([])
  })

  test('tps.rule.phone.reconnect-resumes', async () => {
    server.pending()
    await open(<TPSValidation />)
    server.handlers['/voting/tps/status'] = noAnswer
    await pass(20_000)
    server.handlers = {}
    server.approved()
    const before = server.polls().length
    await setOnline(true)
    expect(server.polls()).toHaveLength(before + 1)
    expect(wentTo()).toEqual(['/voting-tps/vote'])
  })
})

describe('the cast', () => {
  test('tps.rule.phone.lost-cast-response-same-key', async () => {
    await ballot()
    await choose(2)
    let sent = 0
    server.handlers['/voting/tps/cast'] = () => {
      sent += 1
      if (sent === 1) {
        server.voted() // committed, but the answer is lost
        noAnswer()
      }
      return server.confirmation()
    }
    await click('Kirim Suara')
    expect(screen.getByText('Memeriksa status suara Anda...')).toBeTruthy()
    expect(screen.queryByRole('radio')).toBeNull()
    await pass(2000)
    const casts = server.at('/voting/tps/cast')
    expect(casts).toHaveLength(2)
    expect(casts[0].key).toMatch(/^[0-9a-f-]{36}$/)
    expect(casts[1]).toMatchObject({ key: casts[0].key, body: { candidate_id: 102 } })
    expect(wentTo()).toEqual(['/voting-tps/success'])
    expect(sessionStorage).toHaveLength(0)
  })

  test('tps.rule.phone.no-new-key-while-unknown', async () => {
    await ballot()
    await choose(1)
    server.handlers['/voting/tps/cast'] = noAnswer
    await click('Kirim Suara')
    await pass(60_000)
    expect(gaps(server.at('/voting/tps/cast'))).toEqual([2000, 4000, 8000, 16_000])
    expect(screen.getByText('Status suara belum pasti')).toBeTruthy()
    expect(screen.queryByRole('radio')).toBeNull()
    expect(screen.queryByRole('button', { name: /Kembali|Batalkan/ })).toBeNull()

    await click('Cek status') // not recorded: the same choice again, not another one
    expect(screen.queryByRole('radio')).toBeNull()
    server.handlers['/voting/tps/cast'] = () => refusal(429, 'RATE_LIMITED')
    await click('Kirim ulang')
    server.handlers = {}
    await pass(2000)
    expect(new Set(server.at('/voting/tps/cast').map((c) => c.key)).size).toBe(1)
    expect(new Set(server.at('/voting/tps/cast').map((c) => c.body!.candidate_id))).toEqual(new Set([101]))
    expect(wentTo()).toEqual(['/voting-tps/success'])

    // Only a refusal that says "no vote" makes room for a new key.
    cleanup()
    server.voter.has_voted = false
    server.calls = []
    await ballot()
    await choose(1)
    server.handlers['/voting/tps/cast'] = () => refusal(422, 'CANDIDATE_INVALID')
    await click('Kirim Suara')
    server.handlers = {}
    await choose(2)
    await click('Kirim Suara')
    const [a, b] = server.at('/voting/tps/cast')
    expect(a.key).not.toBe(b.key)
  })

  test('429 on the first cast: unknown, never "not recorded"; sent again by itself after the time the server names', async () => {
    await ballot()
    await choose(1)
    server.handlers['/voting/tps/cast'] = () => refusal(429, 'RATE_LIMITED', undefined, { 'Retry-After': '20' })
    await click('Kirim Suara')
    expect(alertText()).toMatch(/belum pasti.*20 detik/)
    expect(screen.queryByRole('radio')).toBeNull()
    server.handlers = {}
    await pass(19_000)
    expect(server.at('/voting/tps/cast')).toHaveLength(1)
    await pass(1000)
    const [a, b] = server.at('/voting/tps/cast')
    expect(b).toMatchObject({ key: a.key, body: { candidate_id: 101 } })
    expect(wentTo()).toEqual(['/voting-tps/success'])
  })

  test('the repeats of a phone, with a check and a resend by hand on top, stay far below the limit of a voter', () => {
    const round = 1 + RETRY_DELAYS_MS.cast.length
    expect(2 * round).toBeLessThanOrEqual(CAST_LIMIT_PER_VOTER / 3)
    expect(2 * RETRY_DELAYS_MS.cast.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(60_000) // two rounds fill a minute
  })

  test('unknown outcome, and the status says it was recorded: success', async () => {
    await ballot()
    await choose(1)
    server.handlers['/voting/tps/cast'] = noAnswer
    await click('Kirim Suara')
    await pass(60_000)
    server.voted()
    await click('Cek status')
    expect(wentTo()).toEqual(['/voting-tps/success'])
  })

  const unanswered = async () => {
    await ballot()
    await choose(1)
    server.handlers['/voting/tps/cast'] = noAnswer
    await click('Kirim Suara')
    await pass(60_000)
    server.handlers = {}
  }
  const keyOf = () => sessionStorage.getItem('tps-cast-key:3:11')
  const said = () => document.body.textContent!

  test('the end comes while the server still decides the vote that was sent: never "not recorded", and the key stays until it is settled', async () => {
    await unanswered()
    const key = keyOf()
    server.close()
    server.deciding = true
    await click('Cek status')
    await pass(20_000)
    expect(screen.getByText('Status suara belum pasti')).toBeTruthy()
    expect(said()).not.toMatch(/tidak tercatat|belum tercatat|ditutup/)
    expect(keyOf()).toBe(key)
    expect(server.at('/voting/receipt').length).toBeGreaterThan(1) // it asks again by itself

    server.deciding = false
    server.voted()
    await pass(PHONE_POLL.maxBackoffMs * 2)
    expect(wentTo()).toContain('/voting-tps/success')
    expect(said()).not.toMatch(/tidak tercatat/)
    expect(keyOf()).toBeNull()
  })

  test.each([['the ballot', <TPSVoting key="a" />], ['the entry page', <VotingTPS key="b" />], ['the waiting page', <TPSValidation key="c" />]])('reloaded on %s after the end: checking, then what the server settled', async (_page, view) => {
    await unanswered()
    const key = keyOf()
    cleanup()
    server.close()
    server.deciding = true
    await open(view)
    await pass(10_000)
    expect(screen.getByText('Memeriksa status suara Anda...')).toBeTruthy()
    expect(said()).not.toMatch(/tidak tercatat|ditutup|Koneksi terputus/)
    server.handlers['/voting/receipt'] = noAnswer
    await pass(PHONE_POLL.maxBackoffMs * 2)
    expect(said()).not.toMatch(/tidak tercatat|ditutup/)
    expect(keyOf()).toBe(key)

    server.handlers = {}
    server.deciding = false // rolled back: now "not recorded" is certain
    await pass(PHONE_POLL.maxBackoffMs * 2)
    expect(said()).toMatch(/ditutup/)
    expect(keyOf()).toBeNull()
  })

  test('the check-in runs out after an unanswered vote: sending again still reaches the server, with the same key', async () => {
    await unanswered()
    const key = keyOf()
    await click('Cek status')
    server.handlers['/voting/tps/status'] = noAnswer
    await pass(900_000)
    expect(said()).not.toMatch(/tidak tercatat|belum tercatat/)
    server.handlers['/voting/tps/cast'] = () => {
      server.voted()
      return server.confirmation()
    }
    await click('Kirim ulang')
    expect(server.at('/voting/tps/cast').at(-1)!.key).toBe(key)
    expect(wentTo()).toEqual(['/voting-tps/success'])
  })

  test('an online vote without an answer, and no check-in: the station page does not call it lost either', async () => {
    sessionStorage.setItem('online-cast-unknown:3:1', '1')
    server.close()
    server.deciding = true
    await open(<VotingTPS />)
    expect(screen.getByText('Memeriksa status suara Anda...')).toBeTruthy()
    expect(said()).not.toMatch(/tidak tercatat|ditutup/)
  })

  test('without a vote sent, an ended visit costs no receipt request', async () => {
    server.approved()
    server.close()
    await open(<TPSVoting />)
    expect(alertText()).toContain(CLOSED)
    expect(server.at('/voting/receipt')).toHaveLength(0)
  })

  test('twelve candidates are twelve choices; when the list is not complete there is no ballot', async () => {
    server.candidates = candidatesUpTo(12)
    await ballot()
    expect(screen.getAllByRole('radio')).toHaveLength(12)
    await choose(12)
    await click('Kirim Suara')
    expect(server.at('/voting/tps/cast')[0].body).toEqual({ candidate_id: 112 })

    cleanup()
    server = new PhoneServer()
    vi.stubGlobal('fetch', server.fetch)
    server.handlers['/elections/1/candidates'] = () => Response.json({ data: { items: candidatesUpTo(10), pagination: { page: 1, limit: 10, total_items: 12, total_pages: 2 } } })
    await ballot()
    expect(screen.queryByRole('radio')).toBeNull()
    expect(screen.getByText('Daftar kandidat gagal dimuat.')).toBeTruthy()
  })

  test('while offline nothing is sent again', async () => {
    await ballot()
    await choose(1)
    server.handlers['/voting/tps/cast'] = noAnswer
    await setOnline(false)
    await click('Kirim Suara')
    await pass(60_000)
    expect(server.at('/voting/tps/cast')).toHaveLength(1)
    server.handlers = {}
    await setOnline(true)
    await pass(0)
    expect(server.at('/voting/tps/cast')).toHaveLength(2)
    expect(wentTo()).toEqual(['/voting-tps/success'])
  })

  test('tps.rule.phone.cast-key-survives-reload', async () => {
    await ballot()
    await choose(1)
    server.handlers['/voting/tps/cast'] = noAnswer
    await click('Kirim Suara')
    const [{ key }] = server.at('/voting/tps/cast')
    cleanup()
    server.handlers = {}
    server.handlers['/voting/tps/cast'] = () => {
      server.voted() // the first ballot had arrived after all
      return server.confirmation()
    }
    await open(<TPSVoting />)
    expect(screen.getByText(/kiriman pertama yang diterima server/)).toBeTruthy()
    await choose(2)
    await click('Kirim Suara')
    expect(server.at('/voting/tps/cast').at(-1)!.key).toBe(key)
    // Which of the two choices counts is said before the confirmation, never that it was the second.
    expect(alertText()).toContain('kiriman pertama yang diterima server')
    expect(wentTo()).toEqual([])
    await click('Lihat konfirmasi')
    expect(wentTo()).toEqual(['/voting-tps/success'])
  })

  test('a vote recorded elsewhere: the choice just sent is said not to count', async () => {
    await ballot()
    await choose(1)
    server.handlers['/voting/tps/cast'] = () => refusal(409, 'ALREADY_VOTED', { method: 'ONLINE', voted_at: '2026-01-05T02:00:00.000Z' })
    await click('Kirim Suara')
    expect(alertText()).toMatch(/Anda sudah memilih.*secara online.*tidak dihitung/)
  })

  test('a voter who has voted is never shown the ballot', async () => {
    server.approved()
    server.voted('ONLINE')
    await open(<TPSVoting />)
    expect(server.at('/elections/1/candidates')).toHaveLength(0)
    expect(screen.queryByRole('radio')).toBeNull()
    expect(wentTo()).toEqual(['/voting-tps/success'])
  })
})

describe('the scanner', () => {
  test('tps.rule.phone.scanner-continuous-decode-fires', async () => {
    installCamera()
    await open(<TPSScanner />)
    await click('Mulai kamera')
    server.handlers['/tps/checkin/scan'] = () => refusal(400, 'QR_WRONG_KIND')
    FakeReader.last.emit('PEMIRA|V1|x')
    await pass(0)
    expect(alertText()).toContain('QR pemilih, pindai QR yang ditempel di TPS')
    server.handlers = {}
    await pass(2000)
    for (let i = 0; i < 5; i++) FakeReader.last.emit(S1) // the reader goes on by itself
    await pass(0)
    expect(server.at('/tps/checkin/scan').map((c) => c.body)).toEqual([{ qr_payload: 'PEMIRA|V1|x' }, { qr_payload: S1 }])
    expect(wentTo()).toEqual(['/voting-tps/validate'])
  })

  test('tps.rule.phone.voted-voter-scan-message', async () => {
    installCamera()
    await open(<TPSScanner />)
    await click('Mulai kamera')
    server.handlers['/tps/checkin/scan'] = () => refusal(409, 'ALREADY_VOTED', { method: 'ONLINE', voted_at: '2026-01-05T02:00:00.000Z' })
    FakeReader.last.emit(S1)
    await pass(0)
    expect(alertText()).toMatch(/Anda sudah memilih secara online pada 5 Januari 2026.*WIB/)
    await click('Lihat konfirmasi')
    expect(wentTo()).toEqual(['/voting-tps/success'])
  })

  test('a scan whose answer is lost is repeated by itself', async () => {
    installCamera()
    await open(<TPSScanner />)
    await click('Mulai kamera')
    server.handlers['/tps/checkin/scan'] = noAnswer
    FakeReader.last.emit(S1)
    await pass(1000)
    server.handlers = {}
    await pass(1000)
    expect(server.at('/tps/checkin/scan')).toHaveLength(2)
    expect(wentTo()).toEqual(['/voting-tps/validate'])
  })

  test('tps.rule.phone.no-enumerate-before-permission', async () => {
    const camera = installCamera('unsupported')
    await open(<TPSScanner />)
    expect(camera.getUserMedia).not.toHaveBeenCalled() // a tap first
    await click('Mulai kamera')
    expect(camera.getUserMedia).toHaveBeenCalledWith({ video: { facingMode: { ideal: 'environment' } } })
    expect(camera.enumerateDevices).not.toHaveBeenCalled()
    expect(FakeReader.last.every).toBe(250)
    cleanup()
    const known = installCamera('granted')
    await open(<TPSScanner />)
    expect(known.getUserMedia).toHaveBeenCalledTimes(1)
  })

  test('tps.rule.phone.ios-video-attributes', async () => {
    installCamera()
    const { container } = await open(<TPSScanner />)
    const video = container.querySelector('video')!
    expect(video.hasAttribute('playsinline')).toBe(true)
    expect(video.muted).toBe(true)
    expect(video.autoplay).toBe(true)
  })

  test('tps.rule.phone.camera-released-on-leave', async () => {
    const camera = installCamera()
    const { unmount } = await open(<TPSScanner />)
    await click('Mulai kamera')
    await setHidden(true)
    expect(camera.tracks[0].stop).toHaveBeenCalled()
    await setHidden(false)
    expect(camera.tracks).toHaveLength(2) // back with the tab
    window.dispatchEvent(new Event('pagehide'))
    expect(camera.tracks[1].stop).toHaveBeenCalled()
    await setHidden(true)
    await setHidden(false)
    await click('◀ Kembali')
    expect(camera.tracks[2].stop).toHaveBeenCalled()
    await click('Mulai kamera')
    unmount()
    expect(camera.tracks[3].stop).toHaveBeenCalled()
    expect(FakeReader.started.every((r) => r.resets > 0)).toBe(true)
  })

  test('tps.rule.phone.camera-denied-fallback', async () => {
    const camera = installCamera()
    camera.getUserMedia.mockRejectedValue(Object.assign(new Error('no'), { name: 'NotAllowedError' }))
    await open(<TPSScanner />)
    await click('Mulai kamera')
    expect(alertText()).toMatch(/Izin kamera ditolak.*Safari.*Chrome/)
    expect(screen.getByRole('button', { name: 'Coba lagi' })).toBeTruthy()
    expect(alertText()).toContain('NIM')
    await click('Tunjukkan QR saya ke petugas')
    expect(wentTo()).toEqual(['/dashboard?qr=1'])
    cleanup()
    camera.getUserMedia.mockRejectedValue(Object.assign(new Error('no'), { name: 'NotFoundError' }))
    await open(<TPSScanner />)
    await click('Mulai kamera')
    expect(alertText()).toContain('Buka halaman ini di Safari atau Chrome')
  })

  test('tps.rule.phone.insecure-context-message', async () => {
    installCamera()
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined })
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false })
    await open(<TPSScanner />)
    await click('Mulai kamera')
    expect(alertText()).toContain('Kamera memerlukan koneksi HTTPS')
    expect(screen.getByRole('button', { name: 'Tunjukkan QR saya ke petugas' })).toBeTruthy()
  })
})

describe('the dashboard QR', () => {
  const shown = () => document.querySelector('[data-testid="voter-qr"] path:last-of-type')?.getAttribute('d')

  test('tps.rule.phone.voter-qr-refreshes', async () => {
    await open(<VoterQrPanel />)
    const issued = () => server.at('/voters/me/tps/qr')
    expect(issued()).toHaveLength(1)
    const first = shown()
    expect(first).toBeTruthy()
    await pass(90_000)
    expect(issued()).toHaveLength(2)
    expect(shown()).not.toBe(first)
    await setHidden(true)
    await pass(300_000)
    expect(issued()).toHaveLength(2)
    await setHidden(false)
    expect(issued()).toHaveLength(3)
    await click('Buat ulang QR')
    expect(server.at('/voters/me/tps/qr/rotate')).toHaveLength(1)
    expect(issued()).toHaveLength(4)

    server.handlers['/voters/me/tps/qr'] = noAnswer // an expired code is not left on screen
    await pass(121_000)
    expect(shown()).toBeUndefined()
  })

  test('watches for the approval for three minutes, then on request', async () => {
    await open(<VoterQrPanel />)
    await pass(PHONE_POLL.qrStopAfterMs)
    expect(new Set(gaps(server.polls()))).toEqual(new Set([5000]))
    const before = server.polls().length
    await pass(60_000)
    expect(server.polls()).toHaveLength(before)
    server.approved()
    await click('Ketuk untuk memantau lagi')
    expect(wentTo()).toEqual(['/voting-tps/vote'])
  })

  test('a refusal is explained and not asked again', async () => {
    server.handlers['/voters/me/tps/qr'] = () => refusal(409, 'VOTING_NOT_OPEN')
    await open(<VoterQrPanel />)
    expect(screen.getByText('QR tersedia setelah voting dibuka.')).toBeTruthy()
    await pass(300_000)
    expect(server.at('/voters/me/tps/qr')).toHaveLength(1)
  })
})

test('tps.rule.phone.reload-resumes', async () => {
  installCamera()
  const screens = { '/voting-tps': VotingTPS, '/voting-tps/scanner': TPSScanner, '/voting-tps/validate': TPSValidation, '/voting-tps/vote': TPSVoting, '/voting-tps/success': TPSSuccess }
  const states: [string, () => void, string][] = [
    ['pending', () => server.pending(), '/voting-tps/validate'],
    ['approved', () => server.approved(), '/voting-tps/vote'],
    ['voted', () => server.voted(), '/voting-tps/success'],
  ]
  for (const [name, set, target] of states) {
    set()
    for (const [at, View] of Object.entries(screens)) {
      resetRouter()
      await open(<View />)
      expect(wentTo(), `${name} at ${at}`).toEqual(at === target ? [] : [target])
      cleanup()
    }
  }
  server = new PhoneServer()
  vi.stubGlobal('fetch', server.fetch)
  for (const View of [TPSValidation, TPSVoting, TPSSuccess]) {
    resetRouter()
    await open(<View />)
    expect(wentTo()).toEqual(['/voting-tps'])
    cleanup()
  }
})

test('tps.rule.phone.success-shows-confirmation-only', async () => {
  server.approved()
  server.voted()
  const { container } = await open(<TPSSuccess />)
  expect(screen.getByRole('heading', { name: 'Suara Anda telah tercatat' })).toBeTruthy()
  expect(container.textContent).toMatch(/5 Januari 2026.*WIB/)
  expect(container.textContent).toContain('Aula Utama')
  expect(container.textContent).not.toMatch(/Paslon|kandidat|token|kode/i)
  expect(server.calls.map((c) => c.path)).toEqual(['/voting/tps/status'])
  await click('Keluar')
  expect(signOut).toHaveBeenCalledWith('/login')
})

const root = path.resolve(__dirname, '../../..')
const read = (file: string) => readFileSync(path.join(root, file), 'utf8')
const phoneFiles = [
  ...['VotingTPS', 'TPSScanner', 'TPSValidation', 'TPSVoting', 'TPSSuccess'].map((v) => `src/views/${v}.tsx`),
  ...readdirSync(path.join(root, 'src/components/tps')).map((f) => `src/components/tps/${f}`),
  ...['useTpsStatus.ts', 'useQrScanner.ts', 'useCancellation.ts'].map((f) => `src/hooks/${f}`),
  'src/services/tpsVoting.ts',
]

test('tps.rule.phone.no-session-storage-state', () => {
  const uses = phoneFiles.flatMap((f) => read(f).split('\n').filter((l) => /(session|local)Storage[.[]/.test(l)))
  expect(uses).toEqual([])
  // The one thing kept is the cast key, through the store that binds it to the account.
  const kept = phoneFiles.flatMap((f) => read(f).split('\n').filter((l) => /markers\.(get|set|remove|ids)\(/.test(l)))
  expect(kept.length).toBeGreaterThan(0)
  for (const line of kept) expect(line).toContain("'tps-cast-key'")
  for (const f of phoneFiles) expect(read(f), f).not.toMatch(/scannedQR|votingMode|voteData|state:/)
})

test('tps.rule.phone.no-mock-candidates', () => {
  for (const f of phoneFiles) {
    const graph = importGraph(path.join(root, f))
    expect(graph.filter((p) => /mockCandidates|data\/tpsPanel/.test(p)), f).toEqual([])
    expect(read(f), f).not.toMatch(/@ts-nocheck|from '.*data\/mock/)
  }
})

test('tps.rule.phone.scan-candidate-redirects', async () => {
  const redirects = await nextConfig.redirects!()
  expect(redirects).toContainEqual({ source: '/voting-tps/scan-candidate', destination: '/voting-tps/vote', permanent: false })
})

test('tps.rule.permissions-policy-camera-voter', async () => {
  const rules = await nextConfig.headers!()
  expect(rules[0]).toEqual({ source: '/:path*', headers: [{ key: 'Permissions-Policy', value: 'camera=()' }] })
  expect(rules.slice(1)).toContainEqual({ source: '/voting-tps/scanner', headers: [{ key: 'Permissions-Policy', value: 'camera=(self)' }] })
  expect(rules).toHaveLength(4)
})
