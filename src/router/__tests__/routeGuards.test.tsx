// Ported from pemira/src/router/__tests__/routeGuards.test.tsx. The guards are route-group layouts that wrap
// their page as children; a redirect is asserted on the (mocked) Next router instead of a MemoryRouter. The
// session comes from the store (plan step 16).
import type { ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { __resetSession, type SessionState } from '../../state/session'
import AdminProtectedRoute from '../AdminProtectedRoute'
import ProtectedRoute from '../ProtectedRoute'
import PublicOnlyRoute from '../PublicOnlyRoute'
import { navigationState, resetRouter, router } from './navigationMock'

vi.mock('next/navigation', async () => (await import('./navigationMock')).nextNavigationMock())

const signedIn = (role: string): Partial<SessionState> => ({ status: 'authenticated', user: { id: 1, username: 'u', role } })
const anonymous: Partial<SessionState> = { status: 'anonymous' }
const show = (Guard: (p: { children: ReactNode }) => ReactNode, session: Partial<SessionState>, pathname = '/') => {
  navigationState.pathname = pathname
  __resetSession(session)
  render(
    <Guard>
      <p>Isi halaman</p>
    </Guard>,
  )
}
const visible = () => screen.queryByText('Isi halaman') !== null

beforeEach(resetRouter)
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('ProtectedRoute (voter pages)', () => {
  it('waits while the session is loading', () => {
    show(ProtectedRoute, { status: 'loading' })
    expect(visible()).toBe(false)
    expect(router.replace).not.toHaveBeenCalled()
  })

  it.each([
    ['anonymous', anonymous],
    ['an admin', signedIn('ADMIN')],
  ])('redirects %s to /login', (_, session) => {
    show(ProtectedRoute, session)
    expect(router.replace).toHaveBeenCalledWith('/login')
    expect(visible()).toBe(false)
  })

  it.each(['STUDENT', 'LECTURER', 'STAFF'])('renders for %s', (role) => {
    show(ProtectedRoute, signedIn(role))
    expect(visible()).toBe(true)
    expect(router.replace).not.toHaveBeenCalled()
  })

  it('asks the server before it believes an assumed anonymous session', async () => {
    let answer: (r: Response) => void = () => {}
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((r) => (answer = r))))
    show(ProtectedRoute, { status: 'anonymous', assumed: true })
    expect(router.replace).not.toHaveBeenCalled()
    await act(async () => answer(Response.json({ id: 1, username: 'u', role: 'STUDENT' })))
    expect(visible()).toBe(true)
    expect(router.replace).not.toHaveBeenCalled()
  })

  it('offers to try again when the session cannot be checked', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ id: 1, username: 'u', role: 'STUDENT' })))
    show(ProtectedRoute, { status: 'loading', failed: true })
    expect(router.replace).not.toHaveBeenCalled()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Coba lagi' })))
    expect(visible()).toBe(true)
  })
})

describe('AdminProtectedRoute', () => {
  it('waits while the session is loading, so a reload never passes through /admin/login', () => {
    show(AdminProtectedRoute, { status: 'loading' }, '/admin/kandidat')
    expect(router.replace).not.toHaveBeenCalled()
  })
  it.each([
    ['anonymous', anonymous, '/admin', '/admin/login'],
    ['a voter', signedIn('STUDENT'), '/admin', '/admin/login'],
    ['a TPS operator', signedIn('TPS_OPERATOR'), '/admin/kandidat', '/tps-panel'],
  ])('redirects %s', (_, session, path, target) => {
    show(AdminProtectedRoute, session, path)
    expect(router.replace).toHaveBeenCalledWith(target)
    expect(visible()).toBe(false)
  })
  it('renders for an admin, and /admin/tps/panel for an operator too', () => {
    show(AdminProtectedRoute, signedIn('SUPER_ADMIN'), '/admin/kandidat')
    expect(visible()).toBe(true)
    cleanup()
    show(AdminProtectedRoute, signedIn('TPS_OPERATOR'), '/admin/tps/panel')
    expect(visible()).toBe(true)
  })
})

describe('PublicOnlyRoute', () => {
  it.each([
    ['loading', { status: 'loading' } as const],
    ['anonymous', anonymous],
    ['an admin session', signedIn('ADMIN')],
  ])('renders the page: %s', (_, session) => {
    show(PublicOnlyRoute, session)
    expect(visible()).toBe(true)
    expect(router.replace).not.toHaveBeenCalled()
  })
  it('redirects a voter to the dashboard', () => {
    show(PublicOnlyRoute, signedIn('STUDENT'))
    expect(router.replace).toHaveBeenCalledWith('/dashboard')
    expect(visible()).toBe(false)
  })
})
