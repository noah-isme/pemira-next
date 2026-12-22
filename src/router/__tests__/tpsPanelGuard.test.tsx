// Fix (d), first half: every /tps-panel route sits under the (tps-panel) layout and its TpsPanelGuard.
// Renders the real layout and the real page module of each route; the page's view is replaced by a marker
// so the test is about access, not about the panel UI (src/views/__tests__/tpsPanel.test.tsx).
import type { ComponentType } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import Layout from '../../app/(tps-panel)/layout'
import { __resetSession } from '../../state/session'
import { appRoutes } from '../routes'
import { resetRouter, router } from './navigationMock'

vi.mock('next/navigation', async () => (await import('./navigationMock')).nextNavigationMock())

const marker = (name: string) => ({ default: () => <p>{`view:${name}`}</p> })
vi.mock('@/views/TPSPanelDashboard', () => marker('TPSPanelDashboard'))
vi.mock('@/views/TPSPanelHistory', () => marker('TPSPanelHistory'))
vi.mock('@/views/TPSQRScanner', () => marker('TPSQRScanner'))
vi.mock('@/views/TPSCheckInSuccess', () => marker('TPSCheckInSuccess'))
vi.mock('@/views/TPSVoterDetail', () => marker('TPSVoterDetail'))
vi.mock('@/views/TPSPanelSettings', () => marker('TPSPanelSettings'))

// The page module at the file path of each legacy URL (dynamic segment `:id` -> `[id]`).
const pageModules: Record<string, () => Promise<{ default: ComponentType }>> = {
  '/tps-panel': () => import('../../app/(tps-panel)/tps-panel/page'),
  '/tps-panel/riwayat': () => import('../../app/(tps-panel)/tps-panel/riwayat/page'),
  '/tps-panel/scan-qr': () => import('../../app/(tps-panel)/tps-panel/scan-qr/page'),
  '/tps-panel/checkin-success': () => import('../../app/(tps-panel)/tps-panel/checkin-success/page'),
  '/tps-panel/detail/:id': () => import('../../app/(tps-panel)/tps-panel/detail/[id]/page'),
  '/tps-panel/settings': () => import('../../app/(tps-panel)/tps-panel/settings/page'),
}

const tpsRoutes = appRoutes.filter((r) => r.group === 'tps-panel')

const session = (role: string | null) =>
  __resetSession(role ? { status: 'authenticated', user: { id: 1, username: 'u', role } } : { status: 'anonymous' })

async function renderRoute(path: string) {
  const loadPage = pageModules[path]
  expect(loadPage, `page.tsx for ${path}`).toBeDefined()
  const { default: Page } = await loadPage()
  render(
    <Layout>
      <Page />
    </Layout>,
  )
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

beforeEach(() => {
  resetRouter()
  vi.stubGlobal('fetch', async () => Response.json({ data: { items: [] } })) // the layout loads the assignments
})

describe('TpsPanelGuard on every /tps-panel route', () => {
  it('covers the six /tps-panel pages (the seventh legacy route is a redirect)', () => {
    expect(tpsRoutes.map((r) => r.path)).toEqual([
      '/tps-panel',
      '/tps-panel/riwayat',
      '/tps-panel/scan-qr',
      '/tps-panel/checkin-success',
      '/tps-panel/detail/:id',
      '/tps-panel/settings',
    ])
  })

  describe.each(tpsRoutes)('$path', ({ path, view }) => {
    it('redirects to /admin/login when signed out', async () => {
      session(null)
      await renderRoute(path)
      expect(router.replace).toHaveBeenCalledWith('/admin/login')
      expect(screen.queryByText(`view:${view}`)).toBeNull()
    })

    it('redirects to /admin/login for a STUDENT session', async () => {
      session('STUDENT')
      await renderRoute(path)
      expect(router.replace).toHaveBeenCalledWith('/admin/login')
      expect(screen.queryByText(`view:${view}`)).toBeNull()
    })

    it.each(['TPS_OPERATOR', 'ADMIN'])('renders for a %s session', async (role) => {
      session(role)
      await renderRoute(path)
      expect(await screen.findByText(`view:${view}`)).toBeDefined()
      expect(router.replace).not.toHaveBeenCalled()
    })
  })

  it('waits (no redirect) while the session is loading', async () => {
    __resetSession()
    await renderRoute('/tps-panel')
    expect(router.replace).not.toHaveBeenCalled()
    expect(screen.queryByText('view:TPSPanelDashboard')).toBeNull()
  })
})
