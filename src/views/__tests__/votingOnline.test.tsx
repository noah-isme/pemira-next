import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { ToastProvider } from '../../components/Toast'
import { __resetSession } from '../../state/session'
import { candidatePage, candidatesUpTo } from '../../test/candidatePages'
import VotingOnline from '../VotingOnline'

vi.mock('next/navigation', async () => (await import('../../router/__tests__/navigationMock')).nextNavigationMock())
vi.mock('../../components/dashboard/DashboardHeader', () => ({ default: () => null }))
vi.mock('../../components/dashboard/DashboardFooter', () => ({ default: () => null }))
vi.mock('react-signature-canvas', async () => {
  const { useImperativeHandle } = await import('react')
  const Pad = ({ ref }: { ref?: React.Ref<unknown> }) => {
    useImperativeHandle(ref, () => ({ isEmpty: () => false, getCanvas: () => null, clear: () => {} }))
    return <div data-testid="signature" />
  }
  return { default: Pad }
})
vi.mock('../../services/onlineVoting', async (original) => ({ ...(await original<object>()), signaturePng: () => 'data:image/png;base64,AA==' }))
const session = { user: {}, hasVoted: false, votingStatus: 'not_voted' }
vi.mock('../../hooks/useVotingSession', () => ({ useVotingSession: () => ({ session, mahasiswa: null, updateSession: () => {} }) }))
const OPEN = { currentStage: 'voting', election: { id: 1, status: 'VOTING_OPEN' } }
const dashboard = { loading: false, user: null, voterStatus: null, ...OPEN }
vi.mock('../../hooks/useDashboardPemilih', () => ({ useDashboardPemilih: () => dashboard }))

const VOTED_AT = '2026-01-05T03:04:00.000Z'
const NOT_VOTED = { data: { has_voted: false, method: null, voted_at: null, signed: false, pending: false } }
const DECIDING = { data: { ...NOT_VOTED.data, pending: true } }
const voted = (method: 'ONLINE' | 'TPS', signed = false): Answer => () => Response.json({ data: { has_voted: true, method, voted_at: VOTED_AT, signed, pending: false } })
type Answer = () => Response
let receipt: Answer
let castAnswer: Answer
let signAnswer: Answer
let casts: { candidate: number; key: string | null }[]
let candidates: (url: string) => Response

beforeEach(() => {
  sessionStorage.clear()
  __resetSession({ status: 'authenticated', user: { id: 3, username: '2000000001', role: 'STUDENT' } })
  casts = []
  Object.assign(dashboard, OPEN)
  candidates = (url) => candidatePage(url, candidatesUpTo(2).map((c) => ({ ...c, id: c.number })))
  receipt = () => Response.json(NOT_VOTED)
  castAnswer = () => Response.json({ data: { voted: true, method: 'ONLINE', voted_at: VOTED_AT } })
  signAnswer = () => Response.json({ data: { message: 'ok' } })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url.startsWith('/api/v1/voting/receipt')) return receipt()
    if (/^\/api\/v1\/elections\/1\/candidates\?/.test(url)) return candidates(url)
    if (/^\/api\/v1\/elections\/1\/candidates\/\d+$/.test(url)) return Response.json({ data: {} })
    if (url === '/api/v1/voting/online/signature') return signAnswer()
    if (url !== '/api/v1/voting/online/cast') throw new Error(`unexpected request ${url}`)
    casts.push({ candidate: JSON.parse(String(init.body)).candidate_id, key: new Headers(init.headers).get('Idempotency-Key') })
    return castAnswer()
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const open = () => act(async () => void render(<ToastProvider><VotingOnline /></ToastProvider>))
const click = (el: HTMLElement) => act(async () => void fireEvent.click(el))
const button = (name: string) => screen.getByRole('button', { name })
const choose = async (id: number) => {
  await click(screen.getByText(`Paslon ${id}`))
  await click(await screen.findByRole('checkbox'))
}
const refusal = (status: number, code: string, details?: unknown, headers?: HeadersInit): Answer => () => Response.json({ code, message: code, details }, { status, headers })
const noAnswer: Answer = () => {
  throw new TypeError('Failed to fetch')
}
const ballot = () => screen.queryByText('Paslon 1')

describe('a vote the server already has', () => {
  test('online: no ballot, but the recorded time and method and the signature step', async () => {
    receipt = voted('ONLINE')
    await open()
    expect(screen.getByText(/Suara Anda tercatat pada .*2026.* secara online/)).toBeTruthy()
    expect(screen.getByTestId('signature')).toBeTruthy()
    expect(ballot()).toBeNull()
  })

  test('at a station: time and method, neither ballot nor signature', async () => {
    receipt = voted('TPS')
    await open()
    expect(screen.getByText(/Tercatat pada .*2026.* melalui TPS/)).toBeTruthy()
    expect(ballot()).toBeNull()
    expect(screen.queryByTestId('signature')).toBeNull()
  })

  test('signed too: when and how it was recorded, no signature step and no invented code', async () => {
    receipt = voted('ONLINE', true)
    await open()
    expect(screen.getByRole('heading', { name: 'Terima Kasih!' })).toBeTruthy()
    expect(screen.getByText('Tercatat pada').nextSibling?.textContent).toMatch(/2026/)
    expect(screen.getByText('Melalui').nextSibling?.textContent).toBe('Online')
    expect(screen.queryByTestId('signature')).toBeNull()
    expect(ballot()).toBeNull()
    expect(document.body.textContent).not.toMatch(/token|kode/i)
  })

  test('unknown because the check failed: no ballot until it succeeds', async () => {
    receipt = noAnswer
    await open()
    expect(ballot()).toBeNull()
    receipt = () => Response.json(NOT_VOTED)
    await click(button('Coba Lagi'))
    expect(ballot()).toBeTruthy()
  })
})

describe('casting', () => {
  test('a cast that was answered goes on to the signature', async () => {
    await open()
    await choose(2)
    await click(button('LANJUT KE TTD'))
    expect(casts.map((c) => c.candidate)).toEqual([2])
    expect(screen.getByTestId('signature')).toBeTruthy()
    expect(screen.queryByText(/kiriman pertama/)).toBeNull()
  })

  test.each([['no answer', noAnswer], ['a server error', refusal(500, 'INTERNAL_ERROR')]])(
    '%s: the choice is locked and can only be sent again, with the same key',
    async (_what, failure) => {
      castAnswer = failure
      await open()
      await choose(1)
      await click(button('LANJUT KE TTD'))
      expect(screen.getByText(/Status suara belum pasti/)).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'BATAL' })).toBeNull()
      expect(screen.queryByText('Paslon 2')).toBeNull()

      // An answer that says nothing about the first attempt keeps it locked.
      castAnswer = refusal(429, 'RATE_LIMITED')
      await click(button('KIRIM ULANG'))
      expect(screen.queryByRole('button', { name: 'BATAL' })).toBeNull()

      castAnswer = () => Response.json({ data: { voted: true, method: 'ONLINE', voted_at: VOTED_AT } })
      await click(button('KIRIM ULANG'))
      expect(screen.getByTestId('signature')).toBeTruthy()
      expect(casts.map((c) => c.candidate)).toEqual([1, 1, 1])
      expect(new Set(casts.map((c) => c.key)).size).toBe(1)
    },
  )

  test('429 on the first cast: the outcome is unknown, and it can be sent again after the time the server names', async () => {
    castAnswer = refusal(429, 'RATE_LIMITED', undefined, { 'Retry-After': '3' })
    await open()
    await choose(1)
    vi.useFakeTimers()
    try {
      await click(button('LANJUT KE TTD'))
      expect(screen.getByText(/Status suara belum pasti/)).toBeTruthy()
      expect(document.body.textContent).not.toMatch(/tidak tercatat|belum terkirim/)
      expect(screen.queryByRole('button', { name: 'BATAL' })).toBeNull()
      expect((button('KIRIM ULANG (3 detik lagi)') as HTMLButtonElement).disabled).toBe(true)
      castAnswer = () => Response.json({ data: { voted: true, method: 'ONLINE', voted_at: VOTED_AT } })
      for (let s = 0; s < 3; s++) await act(() => vi.advanceTimersByTimeAsync(1000))
      await click(button('KIRIM ULANG'))
    } finally {
      vi.useRealTimers()
    }
    expect(screen.getByTestId('signature')).toBeTruthy()
    expect(casts.map((c) => c.candidate)).toEqual([1, 1])
    expect(casts[1].key).toBe(casts[0].key)
  })

  test('a refusal leaves the choice open', async () => {
    castAnswer = refusal(404, 'CANDIDATE_NOT_FOUND')
    await open()
    await choose(1)
    await click(button('LANJUT KE TTD'))
    await click(button('BATAL'))
    expect(screen.getByText('Paslon 2')).toBeTruthy()
  })

  test('already voted: says that the choice just sent does not count', async () => {
    castAnswer = refusal(409, 'ALREADY_VOTED', { method: 'ONLINE', voted_at: VOTED_AT })
    await open()
    await choose(1)
    await click(button('LANJUT KE TTD'))
    expect(screen.getByText(/Pilihan yang baru saja Anda kirim tidak dihitung/)).toBeTruthy()
  })

  test.each<[string, Answer, string]>([
    ['signed in another tab', voted('ONLINE', true), 'Terima Kasih!'],
    ['cast at a station', voted('TPS'), 'Suara Anda sudah tercatat'],
    ['the receipt cannot be read', noAnswer, 'Tanda Tangan Digital'],
  ])('already voted, %s: still says that the choice just sent does not count', async (_what, answer, heading) => {
    castAnswer = refusal(409, 'ALREADY_VOTED', { method: 'ONLINE', voted_at: VOTED_AT })
    await open()
    await choose(1)
    receipt = answer
    await click(button('LANJUT KE TTD'))
    expect(screen.getByText(/Pilihan yang baru saja Anda kirim tidak dihitung/)).toBeTruthy()
    expect(screen.getByRole('heading', { name: heading })).toBeTruthy()
    expect(screen.queryByTestId('signature') !== null).toBe(heading === 'Tanda Tangan Digital')
  })

  test('sign, then reload: not asked again; both visits say the same', async () => {
    await open()
    await choose(2)
    await click(button('LANJUT KE TTD'))
    await click(button('KIRIM SUARA SAH'))
    const said = () => document.querySelector('.result-card')!.textContent
    const first = said()
    expect(first).toMatch(/Tercatat pada.*2026.*Melalui.*Online/)
    expect(first).not.toMatch(/token|kode|Paslon/i)
    cleanup()

    receipt = voted('ONLINE', true)
    await open()
    expect(said()).toBe(first)
    expect(screen.queryByTestId('signature')).toBeNull()
  })

  test('a reload after an unanswered cast: a recorded vote shows no ballot', async () => {
    castAnswer = noAnswer
    await open()
    await choose(1)
    await click(button('LANJUT KE TTD'))
    cleanup()

    receipt = voted('ONLINE')
    await open()
    expect(ballot()).toBeNull()
  })

  test('a reload after an unanswered cast that is not recorded so far: not said to be "not voted", and a new choice is not claimed as the recorded one', async () => {
    castAnswer = noAnswer
    await open()
    expect(screen.getByText('BELUM MEMILIH')).toBeTruthy()
    await choose(1)
    await click(button('LANJUT KE TTD'))
    cleanup()

    // The first cast had not arrived when the page asked, and wins after all.
    castAnswer = () => Response.json({ data: { voted: true, method: 'ONLINE', voted_at: VOTED_AT } })
    await open()
    expect(screen.getByText('BELUM PASTI')).toBeTruthy()
    expect(screen.getByText(/Anda pernah mengirim suara/)).toBeTruthy()
    expect(screen.queryByText('BELUM MEMILIH')).toBeNull()
    await choose(2)
    await click(button('LANJUT KE TTD'))
    expect(screen.getByText(/kiriman pertama yang diterima server/)).toBeTruthy()
  })

  test('two unanswered casts around a reload: the confirmation is still not claimed for the second choice', async () => {
    castAnswer = noAnswer
    await open()
    await choose(1)
    await click(button('LANJUT KE TTD'))
    cleanup()

    // Not committed yet when the reloaded page asks; the second choice gets no answer either.
    await open()
    await choose(2)
    await click(button('LANJUT KE TTD'))

    castAnswer = () => Response.json({ data: { voted: true, method: 'ONLINE', voted_at: VOTED_AT } })
    await click(button('KIRIM ULANG'))
    expect(casts.map((c) => c.candidate)).toEqual([1, 2, 2])
    expect(screen.getByText(/kiriman pertama yang diterima server/)).toBeTruthy()
  })
})

describe('the end comes while the outcome of a cast is unknown', () => {
  const unknown = () => sessionStorage.getItem('online-cast-unknown:3:1')
  const sendWithoutAnswer = async () => {
    castAnswer = noAnswer
    await open()
    await choose(1)
    await click(button('LANJUT KE TTD'))
    cleanup()
    Object.assign(dashboard, { currentStage: 'rekapitulasi', election: { id: 1, status: 'VOTING_CLOSED' } })
  }
  const said = () => document.body.textContent
  afterEach(() => void vi.useRealTimers())

  test('the server still decides it: checking, then the recorded vote; nothing says that it was not recorded', async () => {
    await sendWithoutAnswer()
    vi.useFakeTimers()
    receipt = () => Response.json(DECIDING)
    await open()
    await act(() => vi.advanceTimersByTimeAsync(10_000))
    expect(screen.getByText('Memeriksa status suara Anda...')).toBeTruthy()
    expect(said()).not.toMatch(/Belum Dibuka|ditutup|tidak sempat/)
    expect(unknown()).toBe('1')
    receipt = voted('ONLINE')
    await act(() => vi.advanceTimersByTimeAsync(3000))
    expect(screen.getByText(/Suara Anda tercatat pada .*2026.* secara online/)).toBeTruthy()
    expect(unknown()).toBeNull()
  })

  test('the check fails: that is said, and it can be asked again', async () => {
    await sendWithoutAnswer()
    receipt = noAnswer
    await open()
    expect(screen.getByText('Status suara belum dapat diperiksa')).toBeTruthy()
    expect(unknown()).toBe('1')
    receipt = voted('ONLINE', true)
    await click(button('Coba Lagi'))
    expect(screen.getByRole('heading', { name: 'Terima Kasih!' })).toBeTruthy()
  })

  test('settled without a vote: only now it says so', async () => {
    await sendWithoutAnswer()
    await open()
    expect(said()).toMatch(/Voting telah ditutup.*tidak sempat tercatat/)
    expect(unknown()).toBeNull()
    expect(ballot()).toBeNull()
  })
})

describe('the ballot is complete', () => {
  test('twelve candidates are twelve cards, and the last one can be chosen', async () => {
    candidates = (url) => candidatePage(url, candidatesUpTo(12))
    await open()
    expect(document.querySelectorAll('.kandidat-voting-card')).toHaveLength(12)
    await choose(12)
    await click(button('LANJUT KE TTD'))
    expect(casts.map((c) => c.candidate)).toEqual([112])
  })

  test('a list that does not add up is no ballot; it can be loaded again', async () => {
    candidates = () => Response.json({ data: { items: candidatesUpTo(10), pagination: { page: 1, limit: 10, total_items: 12, total_pages: 2 } } })
    await open()
    expect(document.querySelectorAll('.kandidat-voting-card')).toHaveLength(0)
    expect(screen.getByText('Daftar kandidat gagal dimuat.')).toBeTruthy()
    candidates = (url) => candidatePage(url, candidatesUpTo(12))
    await click(button('Muat Ulang Kandidat'))
    expect(document.querySelectorAll('.kandidat-voting-card')).toHaveLength(12)
  })
})
