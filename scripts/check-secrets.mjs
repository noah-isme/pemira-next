#!/usr/bin/env node
// pnpm check:secrets [<file or directory> ...]                       read-only, no network
// pnpm check:secrets --client [<build directory>]                    the same, for what a browser can download
//
// Checks that no secret of .env.local (or of the shell's environment) has been written where it does not belong,
// and prints a fingerprint per secret instead of its value (plan "Credentials").
// Searched: every file git tracks or would add (so .env.local itself is not), all of git's history and index,
// and the files or directories given as arguments, such as saved command output
// or an agent session's transcript directory. An argument that is a symlink is followed; symlinks (and other
// non-files) found inside are not, and are counted as skipped. A file that vanishes during the scan is counted too.
// With --client only the client files of a finished build (default .next) are searched: .next/static, the prerendered
// pages and their data (.next/server/app and pages, except code), and public/. Searched for: every variable .env.local
// sets, not only the secrets above, apart from those named in NOT_SECRET; also the parts of the database URL and the
// project ref. So a value that is not a secret but has no business in a browser is found too.
// Fingerprint: 8 hex characters of scrypt(value) with a fixed salt. The same value gives the same fingerprint on
// every machine, so a person can compare two places by name and fingerprint; it is slow to guess from and too
// short to confirm a guess. Each value is also found escaped for a URL, HTML, JSON or JavaScript, and inside base64.
// Exit 0: nothing found. 1: a secret was found (named, with the place). 2: error, or with --client something not searched.
import { execFileSync } from "node:child_process";
import { scryptSync } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { projectRoot } from "./db/lib/db.mjs";
import { isLocalHost, normalizeHost } from "./db/lib/local-hosts.mjs";
import { ENV_FILE, loadRemoteEnv } from "./db/lib/remote-env.mjs";

const NAMES = ["DATABASE_URL", "SUPABASE_SECRET_KEY", "JWT_SECRET", "ACCOUNT_CODE_PEPPER", "ACCOUNT_CODE_PEPPER_PREVIOUS", "CRON_SECRET", "PREVIEW_CHECK_SECRET"];

/** Variables a client file may contain, or whose values are ordinary words, numbers or paths. NEXT_PUBLIC_* likewise. */
const NOT_SECRET = new Set([
  "APP_ORIGINS", "SUPABASE_MEDIA_BUCKET", "SUPABASE_BRANDING_BUCKET", "SUPABASE_SIGNATURE_BUCKET", "SUPABASE_IMPORT_BUCKET", "SUPABASE_DB_CA_FILE",
  "ACCOUNT_CODE_PEPPER_ID", "ACCOUNT_CODE_PEPPER_PREVIOUS_ID", "UV_THREADPOOL_SIZE", "PASSWORD_HASH_CONCURRENCY",
  "DB_POOL_MAX", "DB_QUERY_TIMEOUT_MS", "DB_ACQUIRE_TIMEOUT_MS",
  "AUTH_PAIR_LIMIT", "AUTH_PAIR_WINDOW_SECONDS", "AUTH_IDENTIFIER_LIMIT", "AUTH_IDENTIFIER_WINDOW_SECONDS", "AUTH_IP_LIMIT_PER_MINUTE", "AUTH_HASH_CAP_PER_MINUTE",
]);
/** Shorter values would be found by accident. */
const MIN_SEARCHABLE = 8;

/** @param {string} value */
export const fingerprint = (value) => scryptSync(value, "pemira-next fingerprint v1", 4, { N: 2 ** 14, r: 8, p: 1 }).toString("hex");

const NAMED = { "&": "amp", "<": "lt", ">": "gt", '"': "quot", "'": "apos" };
/** @param {number} n */
const hex = (n, width = 0) => n.toString(16).padStart(width, "0").replace(/[a-f]/g, (c) => `[${c}${c.toUpperCase()}]`);
/** @param {string} c */
const literal = (c) => c.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
/** @param {string} c */
const bytes = (c) => [...Buffer.from(c, "utf8")];

/**
 * One character as it may stand in a file read as latin1: itself, or escaped for a URL, HTML, a JavaScript or JSON
 * string, or several of these in a row. Letters and digits are never escaped by what writes such files.
 * @param {string} c
 */
function anyForm(c) {
  if (/[A-Za-z0-9]/.test(c)) return c;
  const code = /** @type {number} */ (c.codePointAt(0));
  const units = Array.from({ length: c.length }, (_, i) => c.charCodeAt(i));
  const named = NAMED[/** @type {keyof typeof NAMED} */ (c)];
  const forms = [
    literal(Buffer.from(c, "utf8").toString("latin1")),
    bytes(c).map((b) => `%(?:25)*${hex(b, 2)}`).join(""),
    `&(?:amp;)*(?:#0*${code}|#[xX]0*${hex(code)}${named ? `|${named}` : ""});`,
    units.map((u) => `\\\\+u${hex(u, 4)}`).join(""),
    ...(code < 256 ? [`\\\\+x${hex(code, 2)}`] : []),
  ];
  return `(?:\\\\*(?:${forms.join("|")}))`;
}

/**
 * Finds a value in any of those forms, or inside base64 of either alphabet, wherever in the encoded data it stands.
 * @param {string} value
 */
function matcher(value) {
  const spell = (/** @type {string} */ s) => [...s].map(anyForm).join("");
  const forms = [spell(value)];
  if (value.length >= MIN_SEARCHABLE) {
    const data = Buffer.from(value, "utf8");
    for (const [offset, skip] of [[0, 0], [1, 2], [2, 3]]) {
      // The characters that depend on the value alone, not on what stands before or after it.
      const whole = Buffer.concat([Buffer.alloc(offset), data]).toString("base64").slice(skip, Math.floor(((offset + data.length) * 8) / 6));
      forms.push([...whole].map((c) => (c === "+" ? `(?:${anyForm("+")}|-)` : c === "/" ? `(?:${anyForm("/")}|_)` : c)).join(""));
    }
  }
  return new RegExp(forms.join("|"));
}

const CHUNK = 2 ** 27;
const OVERLAP = 2 ** 16;
/**
 * The indexes of the secrets found in `content`. In pieces, since a string cannot hold all of a large git store.
 * @param {Buffer} content @param {{ pattern: RegExp }[]} secrets
 */
function findIn(content, secrets) {
  const found = new Set();
  for (let at = 0; at === 0 || at < content.length; at += CHUNK) {
    const text = content.toString("latin1", at, at + CHUNK + OVERLAP);
    secrets.forEach((s, i) => !found.has(i) && s.pattern.test(text) && found.add(i));
  }
  return found;
}

/**
 * The secrets present, each with the pattern to search for. The database password is a secret of its own.
 * @param {Record<string, string | undefined>} env
 * @returns {{ name: string, value: string, pattern: RegExp }[]}
 */
export function secretsOf(env) {
  const out = [];
  let dbUrl = null;
  try {
    dbUrl = new URL(env.DATABASE_URL ?? "");
  } catch {
    /* not set, or not a URL */
  }
  // A local database's URL is documented with its fixture password: not a secret.
  const localDb = dbUrl !== null && isLocalHost(normalizeHost(dbUrl.hostname));
  for (const name of NAMES) {
    if (name === "DATABASE_URL" && localDb) continue;
    const value = env[name]?.trim();
    if (value) out.push({ name, value, pattern: matcher(value) });
  }
  if (dbUrl?.password && !localDb) {
    const value = decodeURIComponent(dbUrl.password);
    out.push({ name: "DATABASE_URL password", value, pattern: matcher(value) });
  }
  return out;
}

/** @typedef {{ skipped: number, vanished: number }} Tally */

/** @param {unknown} e @param {Tally} tally */
function countVanished(e, tally) {
  if (/** @type {NodeJS.ErrnoException} */ (e).code !== "ENOENT") throw e;
  tally.vanished++;
}

/** @param {string} p @param {Tally} tally @returns {string[]} */
function filesUnder(p, tally) {
  try {
    const st = fs.lstatSync(p);
    if (st.isDirectory()) return fs.readdirSync(p).flatMap((f) => filesUnder(path.join(p, f), tally));
    if (st.isFile()) return [p];
    tally.skipped++;
  } catch (e) {
    countVanished(e, tally);
  }
  return [];
}

/**
 * @param {{ env: Record<string, string | undefined>, root: string, extra?: string[] }} o
 * @returns {{ secrets: { name: string, fingerprint: string, places: string[] }[], files: number, skipped: number, vanished: number }}
 */
export function scanForSecrets({ env, root, extra = [] }) {
  const git = (/** @type {string[]} */ ...args) => execFileSync("git", ["-C", root, ...args], { maxBuffer: 2 ** 30, stdio: ["ignore", "pipe", "ignore"] });
  const listed = git("ls-files", "-z", "--cached", "--others", "--exclude-standard").toString("utf8").split("\0").filter(Boolean);
  /** @type {Tally} */
  const tally = { skipped: 0, vanished: 0 };
  // A tracked file deleted from the working tree is normal (its content is in git's objects), not "vanished".
  const tracked = listed.map((f) => path.join(root, f)).filter((f) => {
    const st = fs.lstatSync(f, { throwIfNoEntry: false });
    if (st && !st.isFile()) tally.skipped++;
    return st?.isFile();
  });
  // realpath throws for an argument that does not exist: a mistyped path must not report clean.
  const files = [...tracked, ...extra.flatMap((p) => filesUnder(fs.realpathSync(p), tally))];
  // Every blob git holds, reachable or not: a secret committed and then removed, or only staged once, is found.
  const objects = git("cat-file", "--batch-all-objects", "--batch");
  const secrets = secretsOf(env);
  /** @type {Map<string, string[]>} */
  const places = new Map(secrets.map((s) => [s.name, []]));
  const search = (/** @type {Buffer} */ content, /** @type {string} */ place) => {
    for (const i of findIn(content, secrets)) places.get(secrets[i].name)?.push(place);
  };
  let read = 0;
  for (const f of files) {
    let content;
    try {
      content = fs.readFileSync(f);
    } catch (e) {
      countVanished(e, tally);
      continue;
    }
    read++;
    search(content, path.relative(root, f));
  }
  search(objects, "git objects");
  return { secrets: secrets.map((s) => ({ name: s.name, fingerprint: fingerprint(s.value), places: places.get(s.name) ?? [] })), files: read, ...tally };
}

/**
 * What a browser must not see of `env`: `names` are the variables .env.local sets.
 * @param {Record<string, string | undefined>} env @param {string[]} names
 */
export function clientSecretsOf(env, names) {
  const out = secretsOf(env);
  const add = (/** @type {string} */ name, /** @type {string | undefined} */ value) => {
    if (value && !out.some((s) => s.value === value)) out.push({ name, value, pattern: matcher(value) });
  };
  for (const name of names) if (!NOT_SECRET.has(name) && !name.startsWith("NEXT_PUBLIC_") && name !== "DATABASE_URL") add(name, env[name]?.trim());
  if (out.some((s) => s.name === "DATABASE_URL")) {
    const u = new URL(env.DATABASE_URL ?? "");
    add("DATABASE_URL user", decodeURIComponent(u.username));
    add("DATABASE_URL host", u.hostname);
  }
  add("project ref of SUPABASE_URL", /^https:\/\/([a-z0-9]{15,})\.supabase\.co/.exec(env.SUPABASE_URL?.trim() ?? "")?.[1]);
  return out;
}

/** Code that stays on the server; everything else under .next/server/app and pages is sent to browsers. */
const SERVER_CODE = /\.(js|js\.map|json|nft\.json)$/;

/**
 * @param {{ env: Record<string, string | undefined>, names: string[], build: string, publicDir?: string }} o
 * @returns {{ secrets: { name: string, fingerprint: string | null, places: string[] }[], files: number, unread: number }} unread: symlinks and the like, or files that vanished
 */
export function scanClientFiles({ env, names, build, publicDir }) {
  const tally = { skipped: 0, vanished: 0 };
  const under = (/** @type {string} */ d) => (fs.existsSync(d) ? filesUnder(d, tally) : []);
  const scripts = under(path.join(build, "static"));
  const pages = ["app", "pages"].flatMap((d) => under(path.join(build, "server", d))).filter((f) => !SERVER_CODE.test(f));
  // An unfinished build or a wrong directory must not report clean.
  if (!fs.existsSync(path.join(build, "BUILD_ID")) || !scripts.some((f) => f.endsWith(".js")) || !pages.some((f) => f.endsWith(".html"))) {
    throw new Error("the directory holds no finished production build (BUILD_ID, static/**/*.js, prerendered *.html)");
  }
  const files = [...scripts, ...pages, ...(publicDir ? under(publicDir) : [])];
  const secrets = clientSecretsOf(env, names);
  const result = secrets.map((s) => {
    const searchable = s.value.length >= MIN_SEARCHABLE;
    return { name: s.name, fingerprint: searchable ? fingerprint(s.value) : null, places: /** @type {string[]} */ ([]) };
  });
  for (const f of files) {
    for (const i of findIn(fs.readFileSync(f), secrets)) {
      if (result[i].fingerprint !== null) result[i].places.push(path.relative(path.dirname(build), f));
    }
  }
  return { secrets: result, files: files.length, unread: tally.skipped + tally.vanished };
}

/**
 * Prints the outcome. Exit code: 1 something was found, 2 something could not be searched (which is not "clean"), 0 neither.
 * @param {(m: string) => void} say @param {ReturnType<typeof scanClientFiles>} scan
 */
export function reportClientScan(say, { secrets, files, unread }) {
  if (secrets.length === 0) throw new Error("no variable to look for is set; nothing to check");
  for (const s of secrets) {
    // Of a password a person chose, and of what contains it, even a short fingerprint helps a guesser: not shown.
    const mark = s.fingerprint === null || s.name.startsWith("DATABASE_URL") ? "" : `fingerprint ${s.fingerprint}: `;
    say(`${s.name}: ${mark}${s.fingerprint === null ? "too short to look for, NOT searched" : s.places.length === 0 ? "not found" : `FOUND in ${s.places.join(", ")}`}`);
  }
  if (unread > 0) say(`${unread} entr(ies) NOT searched: symlinks or other non-files, or vanished during the scan`);
  const found = secrets.some((s) => s.places.length > 0);
  const incomplete = unread > 0 || secrets.some((s) => s.fingerprint === null);
  say(`${files} client file(s) searched: ${found ? "FOUND; do not deploy this build" : incomplete ? "INCOMPLETE, see NOT searched above" : "clean"}`);
  return found ? 1 : incomplete ? 2 : 0;
}

/** @param {(m: string) => void} say @param {string[]} args */
function checkClient(say, args) {
  if (args.length > 1) throw new Error("usage: pnpm check:secrets --client [<build directory>]");
  const names = Object.keys(loadRemoteEnv({ rehearse: false, env: {} }));
  const build = path.resolve(args[0] ?? path.join(projectRoot, ".next"));
  return reportClientScan(say, scanClientFiles({ env: loadRemoteEnv({ rehearse: false }), names, build, publicDir: path.join(projectRoot, "public") }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const say = (/** @type {string} */ m) => console.log(`[check:secrets] ${m}`);
  try {
    if (process.argv[2] === "--client") process.exit(checkClient(say, process.argv.slice(3)));
    const { secrets, files, skipped, vanished } = scanForSecrets({ env: loadRemoteEnv({ rehearse: false }), root: projectRoot, extra: process.argv.slice(2) });
    if (secrets.length === 0) throw new Error(`no secret variable is set (${fs.existsSync(ENV_FILE) ? "in .env.local" : ".env.local does not exist"}); nothing to check`);
    for (const s of secrets) say(`${s.name}: fingerprint ${s.fingerprint}: ${s.places.length === 0 ? "not found" : `FOUND in ${s.places.join(", ")}`}`);
    const found = secrets.some((s) => s.places.length > 0);
    if (skipped) say(`${skipped} entr(ies) skipped, NOT searched: symlinks or other non-files`);
    if (vanished) say(`${vanished} entr(ies) vanished during the scan, NOT searched`);
    say(`${files} file(s) and git's objects searched: ${found ? "SECRETS FOUND; rotate them" : "clean"}`);
    process.exitCode = found ? 1 : 0;
  } catch (e) {
    console.error(`[check:secrets] ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 2;
  }
}
