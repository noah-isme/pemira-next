import type { ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AdminLayout from '../../components/admin/AdminLayout'
import { PopupProvider } from '../../components/Popup'
import PageHeader from '../../components/shared/PageHeader'
import { ToastProvider } from '../../components/Toast'
import TPSPanelHeader from '../../components/TPSPanelHeader'
import { __resetSession } from '../../state/session'
import { openPage } from '../../utils/leavePage'
import { hidePageAndPaint } from '../../utils/pageSight'
import { useUnsaved } from '../useUnsaved'

vi.mock('next/navigation', async () => (await import('../../router/__tests__/navigationMock')).nextNavigationMock())

vi.mock('../../utils/leavePage', () => ({ openPage: vi.fn(), reloadPage: vi.fn() }))

const voter = { nama: 'Contoh', nim: '1' }
const show = (ui: ReactNode) =>
  render(
    <PopupProvider>
      <ToastProvider>{ui}</ToastProvider>
    </PopupProvider>,
  )
const click = (name: string | RegExp) => act(async () => fireEvent.click(screen.getByRole('button', { name })))

let calls: string[]
let answer: () => Response
beforeEach(() => {
  __resetSession({ status: 'authenticated', user: { id: 1, username: 'admin', role: 'ADMIN' } })
  calls = []
  answer = () => Response.json({ message: 'ok' })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${url}`)
    return answer()
  }))
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(openPage).mockClear()
})
afterEach(() => {
  cleanup()
  document.documentElement.style.visibility = '' // signing out leaves the page hidden
  Object.defineProperty(document, 'hidden', { configurable: true, value: false })
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('PageHeader: Logout ends the session on the server after the confirmation', async () => {
  show(<PageHeader user={voter} />)
  await click(/Contoh/)
  await click('Logout')
  expect(calls).toEqual([])
  await click('Keluar')
  expect(calls).toEqual(['POST /api/v1/auth/logout'])
  await vi.waitFor(() => expect(openPage).toHaveBeenCalledOnce())
})

it('TPSPanelHeader: the same', async () => {
  show(<TPSPanelHeader operator={{ name: 'Op', role: 'r' }} locationLabel="TPS 1" />)
  await click(/Panitia: Op/)
  await click('Logout')
  await click('Keluar')
  expect(calls).toEqual(['POST /api/v1/auth/logout'])
  await vi.waitFor(() => expect(openPage).toHaveBeenCalledOnce())
})

it('AdminLayout: Logout ends the session; a failure is shown and the user stays', async () => {
  answer = () => Response.json({ code: 'SERVICE_UNAVAILABLE', message: 'x' }, { status: 503 })
  show(<AdminLayout>isi</AdminLayout>)
  await click('Logout')
  expect(calls).toEqual(['POST /api/v1/auth/logout'])
  expect(screen.getByText(/Gagal keluar, Anda masih masuk/)).toBeDefined()
  expect(screen.getByText('isi')).toBeDefined()
  expect(openPage).not.toHaveBeenCalled()
  expect(document.documentElement.style.visibility).toBe('')
})

describe('the page is out of sight before it is left', () => {
  const hidden = () => document.documentElement.style.visibility === 'hidden'
  const leave = async () => {
    show(<AdminLayout>isi</AdminLayout>)
    await click('Logout')
  }

  it('waits until the empty page has been drawn', async () => {
    const frames: FrameRequestCallback[] = []
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => frames.push(f))
    await leave()
    expect(hidden()).toBe(true)
    expect(openPage).not.toHaveBeenCalled()
    await act(async () => frames.shift()!(0)) // before the first frame is drawn
    expect(openPage).not.toHaveBeenCalled()
    await act(async () => frames.shift()!(16))
    expect(openPage).toHaveBeenCalledExactlyOnceWith('/admin/login')
  })

  it('a tab in the background draws no frame and is left at once', async () => {
    vi.stubGlobal('requestAnimationFrame', vi.fn())
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    await leave()
    expect(hidden()).toBe(true)
    expect(openPage).toHaveBeenCalledOnce()
  })

  it('a tab that goes to the background meanwhile is left as well', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', vi.fn())
    const left = vi.fn()
    void hidePageAndPaint().then(left)
    await vi.advanceTimersByTimeAsync(300)
    expect(left).toHaveBeenCalledOnce()
  })
})

describe('a page with something that exists nowhere else', () => {
  const Codes = () => {
    useUnsaved('Kode belum disimpan?')
    return <p>ABCD</p>
  }
  const browserAsks = () => {
    const e = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(e)
    return e.defaultPrevented
  }
  beforeEach(() => show(<AdminLayout><Codes /></AdminLayout>))

  it('asks before the session ends; staying keeps the session and the page', async () => {
    await click('Logout')
    expect(screen.getByText('Kode belum disimpan?')).toBeDefined()
    await click('Tetap di Sini')
    expect(calls).toEqual([])
    expect(openPage).not.toHaveBeenCalled()
    expect(screen.getByText('ABCD')).toBeDefined()
    expect(document.documentElement.style.visibility).toBe('')
    expect(browserAsks()).toBe(true)
  })

  it('leaving is asked once: the browser does not ask again', async () => {
    await click('Logout')
    await click('Ya, Keluar')
    await vi.waitFor(() => expect(openPage).toHaveBeenCalledOnce())
    expect(calls).toEqual(['POST /api/v1/auth/logout'])
    expect(browserAsks()).toBe(false)
  })

  it('a sign-out that fails still keeps it safe', async () => {
    answer = () => Response.json({ code: 'SERVICE_UNAVAILABLE', message: 'x' }, { status: 503 })
    await click('Logout')
    await click('Ya, Keluar')
    expect(openPage).not.toHaveBeenCalled()
    expect(browserAsks()).toBe(true)
  })
})

describe('a page that is not left after all', () => {
  const hidden = () => document.documentElement.style.visibility === 'hidden'
  const leave = async () => {
    vi.useFakeTimers()
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    show(<AdminLayout>isi</AdminLayout>)
    await click('Logout')
    expect(openPage).toHaveBeenCalledOnce()
    expect(hidden()).toBe(true)
  }

  it('is shown again', async () => {
    await leave()
    vi.advanceTimersByTime(9000)
    expect(hidden()).toBe(true) // a slow server is still leaving
    vi.advanceTimersByTime(1000)
    expect(hidden()).toBe(false)
  })

  it('stays hidden while it really is left', async () => {
    await leave()
    window.dispatchEvent(new Event('pagehide'))
    vi.advanceTimersByTime(20_000)
    expect(hidden()).toBe(true)
  })

  it('is shown soon when the browser asked and the user stayed', async () => {
    const ask = (e: Event) => e.preventDefault()
    window.addEventListener('beforeunload', ask)
    try {
      await leave()
      window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
      vi.advanceTimersByTime(1000)
      expect(hidden()).toBe(false)
    } finally {
      window.removeEventListener('beforeunload', ask)
    }
  })
})
