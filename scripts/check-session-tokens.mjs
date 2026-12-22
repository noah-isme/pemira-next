#!/usr/bin/env node
// pnpm check:tokens: fails if session credentials are handled by hand in src/ (plan step 16). The session travels
// only in httpOnly cookies, which the browser attaches and src/server/auth reads. Refused, test files aside:
// - anywhere in src/: the header name `Authorization`, in any case, in code or strings (ALLOWED names the exceptions);
// - in client code (everything but src/server, Route Handlers and the proxy): a function parameter, or a member of
//   a parameter's type, called token, accessToken, ...; a `token` handed to apiFetch/apiRequest; and any mention
//   of an access or refresh token or of the old storage keys.
// It reads the syntax tree, so comments do not count and a voting receipt's `token` field is not confused with these.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** path relative to the project -> why it may name the header */
export const ALLOWED = {
  "src/utils/apiClient.ts": "the API wrapper",
  "src/server/storage.ts": "service key for the Supabase Storage REST API, not a user's session",
  "src/server/http/cache.ts": "a request that carries the header is never answered with a public cache policy",
  "src/server/http/bearer.ts": "the shared secrets of the cron and preview-check routes (plan steps 23 and 18), not a user's session",
  "src/server/auth/require-auth.ts": "the text of Go's 401 message; the header itself is never read",
};

const HEADER = /authorization/i;
const PARAMETER = /^(access|refresh|auth|admin|bearer|session|jwt|id)?_?tokens?$/i;
const SESSION_TOKEN = /^(access|refresh|auth|admin|bearer|session)_?tokens?$/i;
const OLD_KEYS = new Set(["adminAuth", "currentUser"]);

const isTest = (p) => /(\.|\/)(test|spec)\.[cm]?[jt]sx?$/.test(p) || p.includes("/__tests__/");
const isServer = (p) => p.startsWith("src/server/") || p.startsWith("src/app/api/") || /\/route\.[jt]sx?$/.test(p) || p === "src/proxy.ts";

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.[cm]?[jt]sx?$/.test(e.name)) out.push(p);
  }
  return out;
}

/** @returns {{ line: number, what: string }[]} */
export function checkSource(rel, source) {
  const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, /x$/.test(rel) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const client = !isServer(rel);
  const out = [];
  const report = (node, what) => out.push({ line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1, what });
  const nameOf = (n) => (n && (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) ? n.text : "");

  /** Names a parameter introduces: itself, its destructured members, the members of its inline type. */
  const parameterNames = (node, visit) => {
    if (ts.isIdentifier(node)) visit(node, node.text);
    else if (ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) {
      for (const el of node.elements) {
        if (!ts.isBindingElement(el)) continue;
        if (el.propertyName) visit(el, nameOf(el.propertyName));
        parameterNames(el.name, visit);
      }
    }
  };
  const typeMembers = (node, visit) => {
    if (ts.isPropertySignature(node)) visit(node, nameOf(node.name));
    ts.forEachChild(node, (c) => typeMembers(c, visit));
  };

  const visit = (node) => {
    if (!ALLOWED[rel]) {
      const text = ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isJsxText(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node) ? node.text : "";
      if (HEADER.test(text)) report(node, "Authorization");
    }
    if (client) {
      if (ts.isParameter(node)) {
        const check = (at, name) => PARAMETER.test(name) && report(at, `token parameter "${name}"`);
        parameterNames(node.name, check);
        if (node.type) typeMembers(node.type, check);
      } else if (ts.isCallExpression(node) && /^api(Fetch|Request)/.test(nameOf(node.expression))) {
        for (const arg of node.arguments) {
          if (!ts.isObjectLiteralExpression(arg)) continue;
          for (const p of arg.properties) if (PARAMETER.test(nameOf(p.name))) report(p, `token option "${nameOf(p.name)}"`);
        }
      }
      if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && SESSION_TOKEN.test(node.text)) report(node, `session token "${node.text}"`);
      if (ts.isStringLiteralLike(node) && OLD_KEYS.has(node.text)) report(node, `storage key "${node.text}"`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

/** @returns {{ file: string, line: number, what: string }[]} */
export function findSessionTokens(srcDir = path.join(root, "src")) {
  return walk(srcDir).flatMap((abs) => {
    const rel = `src/${path.relative(srcDir, abs).split(path.sep).join("/")}`;
    return isTest(rel) ? [] : checkSource(rel, fs.readFileSync(abs, "utf8")).map((f) => ({ file: rel, ...f }));
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const found = findSessionTokens();
  for (const f of found) console.error(`${f.file}:${f.line}: ${f.what}`);
  if (found.length) {
    console.error(`check:tokens: ${found.length} finding(s); the session is in httpOnly cookies, see src/state/session.ts and src/utils/apiClient.ts`);
    process.exit(1);
  }
  console.log("check:tokens: OK (no Authorization header and no token parameter in src/)");
}
