// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const push = vi.fn()
const replace = vi.fn()
const back = vi.fn()
const forward = vi.fn()
const nav = { pathname: '/admin/dpt', search: '', params: {} as Record<string, string> | null }

vi.mock('next/navigation', () => ({
  useRouter: () => routerStub,
  usePathname: () => nav.pathname,
  useSearchParams: () => new URLSearchParams(nav.search),
  useParams: () => nav.params,
}))
vi.mock('next/link', () => ({
  default: ({ href, replace: r, children, ...rest }: { href: string; replace?: boolean; children?: React.ReactNode } & Record<string, unknown>) => (
    <a href={href} data-replace={String(!!r)} {...rest}>
      {children}
    </a>
  ),
}))

const routerStub = { push, replace, back, forward }

import {
  __resetNavState,
  Link,
  Navigate,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from './compat'

beforeEach(() => {
  vi.clearAllMocks()
  __resetNavState()
  nav.pathname = '/admin/dpt'
  nav.search = ''
  nav.params = {}
})
afterEach(cleanup)

function Nav({ run }: { run: (n: ReturnType<typeof useNavigate>) => void }) {
  const navigate = useNavigate()
  return <button onClick={() => run(navigate)}>go</button>
}

describe('useNavigate', () => {
  it('pushes by default', () => {
    render(<Nav run={(n) => n('/a')} />)
    fireEvent.click(screen.getByText('go'))
    expect(push).toHaveBeenCalledWith('/a')
    expect(replace).not.toHaveBeenCalled()
  })
  it('replaces with { replace: true }', () => {
    render(<Nav run={(n) => n('/login', { replace: true })} />)
    fireEvent.click(screen.getByText('go'))
    expect(replace).toHaveBeenCalledWith('/login')
    expect(push).not.toHaveBeenCalled()
  })
  it('navigate(-1) goes back', () => {
    render(<Nav run={(n) => n(-1)} />)
    fireEvent.click(screen.getByText('go'))
    expect(back).toHaveBeenCalled()
  })
  it('accepts path objects', () => {
    render(<Nav run={(n) => n({ pathname: '/x', search: 'a=1' })} />)
    fireEvent.click(screen.getByText('go'))
    expect(push).toHaveBeenCalledWith('/x?a=1')
  })
  it('state-less navigation does not leave state behind', () => {
    function Probe() {
      return <span data-testid="s">{JSON.stringify(useLocation().state)}</span>
    }
    render(
      <>
        <Nav run={(n) => n('/admin/dpt')} />
        <Probe />
      </>,
    )
    fireEvent.click(screen.getByText('go'))
    expect(screen.getByTestId('s').textContent).toBe('null')
  })
})

describe('useLocation state', () => {
  function Loc() {
    const l = useLocation<{ refresh?: boolean } | null>()
    const navigate = useNavigate()
    return (
      <>
        <span data-testid="p">{l.pathname}{l.search}</span>
        <span data-testid="s">{String(l.state?.refresh ?? 'none')}</span>
        <button onClick={() => navigate(l.pathname, { replace: true, state: {} })}>clear</button>
        <button onClick={() => navigate('/admin/dpt', { state: { refresh: true } })}>send</button>
      </>
    )
  }
  it('carries state to the target and clears it with state: {}', () => {
    nav.search = 'x=1'
    render(<Loc />)
    expect(screen.getByTestId('p').textContent).toBe('/admin/dpt?x=1')
    expect(screen.getByTestId('s').textContent).toBe('none')
    fireEvent.click(screen.getByText('send'))
    expect(push).toHaveBeenCalledWith('/admin/dpt')
    expect(screen.getByTestId('s').textContent).toBe('true')
    fireEvent.click(screen.getByText('clear'))
    expect(replace).toHaveBeenCalledWith('/admin/dpt')
    expect(screen.getByTestId('s').textContent).toBe('none')
  })
  it('ignores state aimed at another path', () => {
    render(<Loc />)
    act(() => {
      sessionStorage.setItem('pemira.navState', JSON.stringify({ target: '/other', state: { refresh: true } }))
      // trigger store notification through a navigation
    })
    fireEvent.click(screen.getByText('clear'))
    expect(screen.getByTestId('s').textContent).toBe('none')
  })
})

describe('useParams', () => {
  function P() {
    const { id } = useParams<{ id: string }>()
    return <span data-testid="id">{id ?? 'undef'}</span>
  }
  it('returns route params', () => {
    nav.params = { id: '42' }
    render(<P />)
    expect(screen.getByTestId('id').textContent).toBe('42')
  })
  it('returns empty object when params are null', () => {
    nav.params = null
    render(<P />)
    expect(screen.getByTestId('id').textContent).toBe('undef')
  })
})

describe('useSearchParams', () => {
  function S() {
    const [sp, setSp] = useSearchParams()
    return (
      <>
        <span data-testid="t">{sp.get('tpsId') ?? 'none'}</span>
        <button onClick={() => setSp({ tpsId: '9' })}>set</button>
        <button onClick={() => setSp((p) => { p.set('q', 'a'); return p }, { replace: true })}>fn</button>
        <button onClick={() => setSp({})}>clear</button>
      </>
    )
  }
  it('reads params', () => {
    nav.search = 'tpsId=7'
    render(<S />)
    expect(screen.getByTestId('t').textContent).toBe('7')
  })
  it('sets params via push / updater with replace / empty', () => {
    nav.search = 'tpsId=7'
    nav.pathname = '/tps-panel'
    render(<S />)
    fireEvent.click(screen.getByText('set'))
    expect(push).toHaveBeenCalledWith('/tps-panel?tpsId=9')
    fireEvent.click(screen.getByText('fn'))
    expect(replace).toHaveBeenCalledWith('/tps-panel?tpsId=7&q=a')
    fireEvent.click(screen.getByText('clear'))
    expect(push).toHaveBeenLastCalledWith('/tps-panel')
  })
})

describe('Link', () => {
  it('renders href, className, forwards onClick and replace', () => {
    const onClick = vi.fn()
    render(
      <Link to="/dashboard" className="x" replace onClick={onClick}>
        hi
      </Link>,
    )
    const a = screen.getByText('hi')
    expect(a.getAttribute('href')).toBe('/dashboard')
    expect(a.className).toBe('x')
    expect(a.getAttribute('data-replace')).toBe('true')
    fireEvent.click(a)
    expect(onClick).toHaveBeenCalled()
  })
  it('stores state on click', () => {
    nav.pathname = '/dashboard'
    function L() {
      const l = useLocation<{ a?: number } | null>()
      return (
        <>
          <Link to="/dashboard" state={{ a: 1 }}>go</Link>
          <span data-testid="s">{l.state?.a ?? 'none'}</span>
        </>
      )
    }
    render(<L />)
    fireEvent.click(screen.getByText('go'))
    expect(screen.getByTestId('s').textContent).toBe('1')
  })
})

describe('Navigate', () => {
  it('replaces on mount when replace is set', () => {
    render(<Navigate to="/login" replace />)
    expect(replace).toHaveBeenCalledWith('/login')
  })
  it('pushes otherwise', () => {
    render(<Navigate to="/login" />)
    expect(push).toHaveBeenCalledWith('/login')
  })
})
