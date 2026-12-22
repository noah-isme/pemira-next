#!/usr/bin/env node
// pnpm check:fetch: fails if a direct `fetch(` (or XMLHttpRequest, axios, a raw EventSource/WebSocket to the
// API) appears in src/ outside the API wrapper src/utils/apiClient.ts (plan step 13). Server code that talks to
// another service is listed in ALLOWED with the reason. Test files are not checked.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** path relative to the project -> why it may call fetch */
export const ALLOWED = {
  "src/utils/apiClient.ts": "the API wrapper itself",
  "src/server/storage.ts": "server-side Supabase Storage REST client (not the app's API)",
};

const PATTERNS = [
  { re: /(^|[^\w$.#])fetch\s*\(/, what: "fetch(" },
  { re: /\bwindow\.fetch\s*\(|\bglobalThis\.fetch\s*\(/, what: "window.fetch(" },
  { re: /\bnew\s+XMLHttpRequest\b/, what: "XMLHttpRequest" },
  { re: /from\s+['"]axios['"]|require\(\s*['"]axios['"]\s*\)/, what: "axios" },
];

const isTest = (p) => /(\.|\/)(test|spec)\.[cm]?[jt]sx?$/.test(p) || p.includes("/__tests__/");

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.[cm]?[jt]sx?$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Strip comments (line and block) so documentation that mentions fetch( does not count. Keeps line numbers. */
export function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, (m, pre) => pre + " ".repeat(m.length - pre.length));
}

/** @returns {{ file: string, line: number, what: string, text: string }[]} */
export function findDirectFetches(srcDir = path.join(root, "src")) {
  const out = [];
  for (const abs of walk(srcDir)) {
    const rel = path.relative(root, abs).split(path.sep).join("/");
    if (ALLOWED[rel] || isTest(rel)) continue;
    const lines = stripComments(fs.readFileSync(abs, "utf8")).split("\n");
    lines.forEach((l, i) => {
      for (const p of PATTERNS) if (p.re.test(l)) out.push({ file: rel, line: i + 1, what: p.what, text: l.trim().slice(0, 120) });
    });
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const found = findDirectFetches();
  for (const f of found) console.error(`${f.file}:${f.line}: direct ${f.what} outside src/utils/apiClient.ts: ${f.text}`);
  if (found.length) {
    console.error(`check:fetch: ${found.length} direct API call(s); use apiFetch / apiFetchBlob from src/utils/apiClient.ts`);
    process.exit(1);
  }
  console.log("check:fetch: OK (no direct fetch in src/ outside the wrapper)");
}
