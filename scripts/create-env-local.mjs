#!/usr/bin/env node
// node scripts/create-env-local.mjs --from <env file> [--ca-file <certificate>] [--to <file>]
//
// Creates .env.local for the Supabase project (plan step 12, "Credentials") without showing a value: copies by
// variable name from another env file and prints names, line numbers and what was adjusted, nothing else.
//   DATABASE_URL        the one Supabase shared-pooler URL among the file's DATABASE_URL lines, commented out or
//                       not. Written for transaction mode (port 6543) with sslmode=verify-full as its only
//                       parameter and the password percent-encoded.
//   SUPABASE_URL, SUPABASE_SECRET_KEY, SUPABASE_PUBLISHABLE_KEY, SUPABASE_*_BUCKET
//                       copied; a bucket the file does not name gets the default of db/storage/buckets.json.
//   JWT_SECRET, ACCOUNT_CODE_PEPPER   always newly generated; the source's are reported as not copied.
//   SUPABASE_DB_CA_FILE from --ca-file (a path, not a secret). APP_ORIGINS: http://localhost:3000.
// Nothing else of the source is copied. An existing target is never changed. The file is created with mode 600 and
// only after the remote commands' own host policy has accepted its content. No network.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, projectRoot } from "./db/lib/db.mjs";
import { ENV_FILE, POOLER_HOST, projectIdentity, RemoteConfigError, resolveKey, resolveRemoteDatabase, TRANSACTION_PORT } from "./db/lib/remote-env.mjs";

/** @typedef {{ name: string, value: string, line: number, commented: boolean }} Entry */

/** Assignments of an env file, those behind a `#` included. @param {string} text @returns {Entry[]} */
export function readEntries(text) {
  const out = [];
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const m = /^\s*((?:#\s*)*)(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*)$/.exec(raw);
    if (!m) continue;
    const quoted = /^(["'])(.*?)\1\s*(?:#.*)?$/.exec(m[3]);
    const value = quoted ? quoted[2] : m[3].replace(/\s+#.*$/, "").trim();
    if (value) out.push({ name: m[2], value, line: i + 1, commented: m[1] !== "" });
  }
  return out;
}

/**
 * A shared-pooler URL in the form the app and the remote commands use, or null if it is not one. The password may
 * stand unencoded in the source (`@`, `/`, `#`), which `new URL` would misread, so the string is split by hand.
 * @param {string} raw
 */
export function normalizePoolerUrl(raw) {
  const m = /^postgres(?:ql)?:\/\/([^:/@\s]+):(.*)@([^@/:?#\s]+)(?::(\d+))?\/([^?#\s]+)(\?\S*)?$/.exec(raw);
  if (!m || !POOLER_HOST.test(m[3].toLowerCase())) return null;
  let password = m[2];
  try {
    password = decodeURIComponent(password);
  } catch {
    /* a literal percent sign: the password was not encoded */
  }
  const encoded = encodeURIComponent(password).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const params = [...new URLSearchParams(m[6] ?? "").keys()];
  const notes = [];
  if (m[4] !== String(TRANSACTION_PORT)) notes.push(`port set to ${TRANSACTION_PORT}`);
  if (encoded !== m[2]) notes.push("password percent-encoded");
  if (params.length !== 1 || new URLSearchParams(m[6]).get("sslmode") !== "verify-full") notes.push("parameters replaced by sslmode=verify-full");
  return { url: `postgresql://${m[1]}:${encoded}@${m[3].toLowerCase()}:${TRANSACTION_PORT}/${m[5]}?sslmode=verify-full`, notes };
}

/**
 * @param {{ source: string, caFile?: string, buckets: Record<string, { env: string, default: string }> }} o
 * @returns {{ content: string, report: string[] }} report never contains a value
 */
export function buildEnvLocal({ source, caFile, buckets }) {
  const entries = readEntries(source);
  const at = (/** @type {Entry} */ e) => `line ${e.line}${e.commented ? ", commented out there" : ""}`;
  /** @type {[string, string][]} */
  const vars = [];
  const report = [];

  /** @type {Map<string, { e: Entry, notes: string[] }>} */
  const poolers = new Map();
  for (const e of entries.filter((x) => x.name === "DATABASE_URL")) {
    const n = normalizePoolerUrl(e.value);
    if (n && !poolers.has(n.url)) poolers.set(n.url, { e, notes: n.notes });
  }
  if (poolers.size !== 1) {
    const lines = [...poolers.values()].map((p) => p.e.line).join(", ");
    throw new RemoteConfigError(poolers.size === 0 ? "the source has no DATABASE_URL line that is a Supabase shared-pooler URL" : `the source has several different pooler DATABASE_URL lines (${lines}); leave one`);
  }
  const [[url, { e, notes }]] = poolers;
  vars.push(["DATABASE_URL", url]);
  report.push(`DATABASE_URL: copied (${at(e)}${notes.length ? `; ${notes.join("; ")}` : ""})`);

  /** Active lines only: a commented key or address is somebody's old one. */
  const copy = (/** @type {string} */ name) => {
    const found = entries.filter((x) => x.name === name && !x.commented);
    if (new Set(found.map((x) => x.value)).size > 1) throw new RemoteConfigError(`the source sets ${name} to different values (lines ${found.map((x) => x.line).join(", ")})`);
    if (found.length === 0) return false;
    // Characters an env file or Next's variable expansion would read differently from what was meant.
    if (/[\s"'`$#\\]/.test(found[0].value)) throw new RemoteConfigError(`${name} (line ${found[0].line}) has a character that is not expected in it`);
    vars.push([name, found[0].value]);
    report.push(`${name}: copied (${at(found[0])})`);
    return true;
  };
  for (const name of ["SUPABASE_URL", "SUPABASE_SECRET_KEY"]) if (!copy(name)) throw new RemoteConfigError(`the source does not set ${name}`);
  if (!copy("SUPABASE_PUBLISHABLE_KEY")) {
    vars.push(["SUPABASE_PUBLISHABLE_KEY", ""]);
    report.push("SUPABASE_PUBLISHABLE_KEY: NOT in the source; add it by hand (needed by access:check:remote)");
  }
  for (const b of Object.values(buckets)) {
    if (!copy(b.env)) {
      vars.push([b.env, b.default]);
      report.push(`${b.env}: default of db/storage/buckets.json`);
    }
  }
  for (const name of ["JWT_SECRET", "ACCOUNT_CODE_PEPPER"]) {
    vars.push([name, randomBytes(48).toString("base64url")]);
    report.push(`${name}: newly generated${entries.some((x) => x.name === name) ? " (the source's is not copied)" : ""}`);
  }
  vars.push(["APP_ORIGINS", "http://localhost:3000"]);
  report.push("APP_ORIGINS: http://localhost:3000");
  vars.push(["SUPABASE_DB_CA_FILE", caFile ? path.resolve(caFile) : ""]);
  report.push(`SUPABASE_DB_CA_FILE: ${caFile ? "set from --ca-file" : "NOT set; needed if the server certificate cannot be verified without it"}`);

  const env = Object.fromEntries(vars);
  resolveRemoteDatabase({ rehearse: false, env });
  resolveKey(env, "SUPABASE_SECRET_KEY", false);
  if (env.SUPABASE_PUBLISHABLE_KEY) resolveKey(env, "SUPABASE_PUBLISHABLE_KEY", false);
  report.push(`accepted by the remote commands' host policy: ${projectIdentity({ rehearse: false, env })}`);
  const quote = (/** @type {string} */ v) => (/[\s#]/.test(v) ? `"${v}"` : v);
  return { content: `# Created by scripts/create-env-local.mjs. Never commit; never print.\n${vars.map(([k, v]) => `${k}=${quote(v)}`).join("\n")}\n`, report };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const say = (/** @type {string} */ m) => console.log(`[create-env-local] ${m}`);
  try {
    const { opts, rest } = parseArgs(process.argv.slice(2));
    if (typeof opts.from !== "string" || rest.length > 0 || Object.entries(opts).some(([k, v]) => !["from", "to", "ca-file"].includes(k) || typeof v !== "string")) {
      throw new RemoteConfigError("usage: node scripts/create-env-local.mjs --from <env file> [--ca-file <certificate>] [--to <file>]");
    }
    const to = typeof opts.to === "string" ? path.resolve(opts.to) : ENV_FILE;
    if (fs.existsSync(to)) throw new RemoteConfigError("the target file already exists and is left as it is; move it away first");
    const buckets = JSON.parse(fs.readFileSync(path.join(projectRoot, "db/storage/buckets.json"), "utf8")).buckets;
    const { content, report } = buildEnvLocal({ source: fs.readFileSync(opts.from, "utf8"), caFile: typeof opts["ca-file"] === "string" ? opts["ca-file"] : undefined, buckets });
    fs.writeFileSync(to, content, { flag: "wx", mode: 0o600 });
    for (const line of report) say(line);
    say("file created with mode 600");
  } catch (e) {
    // Only this script's own messages are known to hold no value.
    const code = /** @type {{ code?: string }} */ (e)?.code;
    console.error(`[create-env-local] ${e instanceof RemoteConfigError ? e.message : `failed${code ? ` (${code})` : ""}`}`);
    process.exitCode = 2;
  }
}
