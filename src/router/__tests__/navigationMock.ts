import { vi } from 'vitest'

/** Shared next/navigation mock for guard tests: records redirects instead of navigating. */
export const router = {
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  forward: vi.fn(),
  refresh: vi.fn(),
  prefetch: vi.fn(),
}

export const navigationState = { pathname: '/', search: '', params: {} as Record<string, string> }

export const nextNavigationMock = () => ({
  useRouter: () => router,
  usePathname: () => navigationState.pathname,
  useSearchParams: () => new URLSearchParams(navigationState.search),
  useParams: () => navigationState.params,
})

export const resetRouter = () => {
  Object.values(router).forEach((fn) => fn.mockReset())
  Object.assign(navigationState, { search: '', params: {} })
}
