// The App Router file tree must contain exactly one page per legacy SPA URL, in the route group whose layout
// carries that URL's guard, and each page must render the view the SPA rendered.
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { appRoutes } from '../routes'

const appDir = path.resolve(__dirname, '../../app')

function findPages(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) return e.name === 'api' ? [] : findPages(p)
    return e.name === 'page.tsx' ? [path.relative(appDir, p)] : []
  })
}

const expectedFile = (group: string, urlPath: string) =>
  path.join(`(${group})`, ...urlPath.split('/').filter(Boolean).map((s) => (s.startsWith(':') ? `[${s.slice(1)}]` : s)), 'page.tsx')

describe('route manifest', () => {
  it('has the 52 legacy URLs but the two redirects and the removed /demo', () => {
    expect(appRoutes).toHaveLength(49)
    expect(new Set(appRoutes.map((r) => r.path)).size).toBe(49)
    for (const path of ['/voting-tps/scan-candidate', '/tps-panel/mode-voting', '/demo']) expect(appRoutes.some((r) => r.path === path)).toBe(false)
  })

  it('maps every URL to one page file in its guard group, and nothing else', () => {
    const expected = appRoutes.map((r) => expectedFile(r.group, r.path)).sort()
    expect(findPages(appDir).sort()).toEqual(expected)
  })

  it.each(appRoutes)('$path renders views/$view', ({ group, path: urlPath, view }) => {
    const source = readFileSync(path.join(appDir, expectedFile(group, urlPath)), 'utf8')
    // Static import, or next/dynamic import() for the browser-only (camera/QR/signature) views.
    const imports = [`from '@/views/${view}'`, `import('@/views/${view}')`]
    expect(imports.some((needle) => source.includes(needle)), `${urlPath} imports views/${view}`).toBe(true)
  })

  it('has a layout per guarded group', () => {
    for (const group of ['public-only', 'voter', 'admin', 'tps-panel']) {
      expect(readdirSync(path.join(appDir, `(${group})`))).toContain('layout.tsx')
    }
  })
})
