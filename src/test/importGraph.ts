import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

const src = path.resolve(__dirname, '..')

function resolve(from: string, specifier: string): string | null {
  const base = specifier.startsWith('@/') ? path.join(src, specifier.slice(2)) : specifier.startsWith('.') ? path.resolve(path.dirname(from), specifier) : null
  if (!base) return null
  const candidates = [base, ...['.ts', '.tsx', '.js', '/index.ts', '/index.tsx'].map((e) => base + e)]
  return candidates.find((p) => existsSync(p) && statSync(p).isFile()) ?? null
}

/** Every module of `src/` that ends up in a bundle through `entry` (type-only imports do not), relative to `src/`. */
export function importGraph(entry: string): string[] {
  const seen = new Set<string>()
  const queue = [entry]
  for (let file = queue.pop(); file; file = queue.pop()) {
    if (seen.has(file)) continue
    seen.add(file)
    if (!/\.[jt]sx?$/.test(file)) continue
    const code = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText
    for (const { fileName } of ts.preProcessFile(code, true, true).importedFiles) {
      const target = resolve(file, fileName)
      if (target) queue.push(target)
    }
  }
  return [...seen].map((p) => path.relative(src, p)).sort()
}
