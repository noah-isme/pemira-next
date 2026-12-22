// Connection values of the *:remote commands (plan step 12), read by variable name from the shell's environment
// or, for names the shell does not set, from .env.local. Values are never printed; errors name variables only.
//
// Host policy (the counterpart of lib/local-hosts.mjs, which keeps every other db command on local hosts):
//   remote (default)     DATABASE_URL must be the project's shared pooler, `*.pooler.supabase.com:6543`, as user
//                        `postgres.<project ref>`, and SUPABASE_URL is required and must be the same project.
//                        Administrative commands use the same URL with port 5432 (the pooler's session mode).
//                        TLS is always verified; SUPABASE_DB_CA_FILE names the project's CA certificate file for the
//                        administrative connection.
//   --rehearse-local     the same code against a local Postgres or storage stand-in: every host must be on the
//                        local allowlist, and .env.local is NOT read, so a rehearsal cannot reach the project.
// Nothing else is accepted, so a forgotten shell DATABASE_URL makes a command refuse, not act elsewhere.
import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { projectRoot } from "./db.mjs";
import { assertLocalDatabase, isLocalHost, normalizeHost } from "./local-hosts.mjs";

export const ENV_FILE = path.join(projectRoot, ".env.local");
export const POOLER_HOST = /^[a-z0-9-]+\.pooler\.supabase\.com$/;
const POOLER_USER = /^postgres\.([a-z0-9]{15,})$/;
export const TRANSACTION_PORT = 6543;
export const SESSION_PORT = 5432;
/** Query parameters DATABASE_URL may carry. Anything else (host=, user=, options=, ...) could redirect the connection. */
const URL_PARAMS = new Set(["sslmode", "sslrootcert", "application_name", "pgbouncer"]);
/** node-postgres and libpq fall back to these; a remote command must depend on nothing but the named variables. */
const PG_VARS = ["PGHOST", "PGHOSTADDR", "PGPORT", "PGUSER", "PGDATABASE", "PGOPTIONS", "PGSERVICE", "PGSSLMODE"];

export class RemoteConfigError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "RemoteConfigError";
  }
}

/** @typedef {Record<string, string | undefined>} Env */

/**
 * The variables a command sees: the shell's, then (remote mode only) .env.local for names the shell leaves empty.
 * @param {{ rehearse: boolean, env?: Env, file?: string }} o
 * @returns {Env}
 */
export function loadRemoteEnv({ rehearse, env = process.env, file = ENV_FILE }) {
  if (rehearse || !fs.existsSync(file)) return { ...env };
  const out = /** @type {Env} */ (parseEnv(fs.readFileSync(file, "utf8")));
  for (const [k, v] of Object.entries(env)) if (v !== undefined && v !== "") out[k] = v;
  return out;
}

/** The variables remote commands read; their source, never their value, is printed. */
const REPORTED = [
  "DATABASE_URL", "SUPABASE_URL", "SUPABASE_SECRET_KEY", "SUPABASE_PUBLISHABLE_KEY", "SUPABASE_DB_CA_FILE", "APP_ORIGINS",
  "SUPABASE_MEDIA_BUCKET", "SUPABASE_BRANDING_BUCKET", "SUPABASE_SIGNATURE_BUCKET", "SUPABASE_IMPORT_BUCKET",
  "DB_POOL_MAX", "DB_QUERY_TIMEOUT_MS", "DB_ACQUIRE_TIMEOUT_MS",
];

/**
 * Where each variable of loadRemoteEnv came from, as "shell: A, B; .env.local: C".
 * @param {{ rehearse: boolean, env?: Env, file?: string }} o
 */
export function describeSources({ rehearse, env = process.env, file = ENV_FILE }) {
  const all = loadRemoteEnv({ rehearse, env, file });
  const names = REPORTED.filter((n) => all[n]);
  const list = (/** @type {string[]} */ l) => l.join(", ") || "none";
  return `shell: ${list(names.filter((n) => env[n]))}; .env.local: ${list(names.filter((n) => !env[n]))}`;
}

/** @param {Env} env @param {string} name */
export function requireVar(env, name) {
  const v = env[name]?.trim();
  if (!v) throw new RemoteConfigError(`${name} is not set (shell environment or .env.local)`);
  return v;
}

/** Project ref of SUPABASE_URL, or null. @param {string} raw */
const refOfUrl = (raw) => /^https:\/\/([a-z0-9]{15,})\.supabase\.co\/?$/.exec(raw)?.[1] ?? null;

/**
 * Which project the variables name, in a form a person can compare with the dashboard's address: the first four
 * characters of the project ref. The ref itself is not printed.
 * @param {{ rehearse: boolean, env: Env }} o
 */
export function projectIdentity({ rehearse, env }) {
  if (rehearse) return "local rehearsal";
  resolveRemoteApi({ rehearse, env });
  return `project ${refOfUrl(requireVar(env, "SUPABASE_URL"))?.slice(0, 4)}...`;
}

/**
 * @typedef {{ host: string, port: number, user: string, password: string, database: string, ssl: false | { ca?: string, rejectUnauthorized: true } }} PgConfig
 * @typedef {{ rehearse: boolean, session: PgConfig, appUrl: string, secrets: string[] }} RemoteDatabase
 */

/**
 * @param {{ rehearse: boolean, env: Env }} o env as returned by loadRemoteEnv
 * @returns {RemoteDatabase} `session` for administrative connections, `appUrl` for the app's own pool, which brings its own CA (src/server/supabase-ca.ts)
 */
export function resolveRemoteDatabase({ rehearse, env }) {
  const raw = requireVar(env, "DATABASE_URL");
  const set = PG_VARS.filter((k) => env[k]);
  if (set.length > 0) throw new RemoteConfigError(`unset ${set.join(", ")}: remote commands take the connection from DATABASE_URL only`);
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new RemoteConfigError("DATABASE_URL is not a valid URL (is the password percent-encoded?)");
  }
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new RemoteConfigError("DATABASE_URL must be a postgres:// or postgresql:// URL");
  const keys = [...u.searchParams.keys()];
  if (new Set(keys).size !== keys.length) throw new RemoteConfigError("DATABASE_URL repeats a query parameter");
  const odd = [...new Set(u.searchParams.keys())].filter((k) => !URL_PARAMS.has(k));
  if (odd.length > 0) throw new RemoteConfigError(`DATABASE_URL has a query parameter that is not allowed here (allowed: ${[...URL_PARAMS].join(", ")})`);
  let user, password, database;
  try {
    [user, password, database] = [u.username, u.password, u.pathname.slice(1)].map(decodeURIComponent);
  } catch {
    throw new RemoteConfigError("DATABASE_URL has an invalid percent-encoding");
  }
  if (!user || !password || !database) throw new RemoteConfigError("DATABASE_URL must name a user, a password and a database");
  const host = normalizeHost(u.hostname);
  const sslmode = u.searchParams.get("sslmode");

  if (rehearse) {
    try {
      assertLocalDatabase({ url: raw, env });
      if (!isLocalHost(host) || host === "") throw new Error("not local");
    } catch {
      throw new RemoteConfigError("--rehearse-local needs DATABASE_URL to name a local host (localhost, 127.0.0.0/8 or ::1)");
    }
    return {
      rehearse,
      session: { host, port: Number(u.port || 5432), user, password, database, ssl: false },
      appUrl: raw,
      secrets: [raw, password],
    };
  }

  const ref = POOLER_USER.exec(user)?.[1];
  if (!POOLER_HOST.test(host) || Number(u.port) !== TRANSACTION_PORT || !ref) {
    throw new RemoteConfigError(
      `DATABASE_URL is not the Supabase shared pooler in transaction mode (host *.pooler.supabase.com, port ${TRANSACTION_PORT}, user postgres.<project ref>); ` +
        "for a run against a local database pass --rehearse-local",
    );
  }
  // The app verifies TLS for a Supabase host whatever the URL says (src/server/db-connection.ts); a URL that asks for less is refused.
  if (sslmode !== "verify-full") throw new RemoteConfigError("DATABASE_URL must carry sslmode=verify-full");
  if (refOfUrl(requireVar(env, "SUPABASE_URL")) !== ref) throw new RemoteConfigError("DATABASE_URL and SUPABASE_URL do not name the same project");
  const ca = readCa(env);
  return {
    rehearse,
    session: { host, port: SESSION_PORT, user, password, database, ssl: { rejectUnauthorized: true, ...(ca ? { ca: ca.pem } : {}) } },
    appUrl: raw,
    secrets: [raw, password, u.password, user, host, ref],
  };
}

/** @param {Env} env */
function readCa(env) {
  const f = env.SUPABASE_DB_CA_FILE?.trim();
  if (!f) return null;
  const file = path.resolve(projectRoot, f);
  let pem;
  try {
    pem = fs.readFileSync(file, "utf8");
  } catch {
    throw new RemoteConfigError("the file named by SUPABASE_DB_CA_FILE cannot be read");
  }
  if (!pem.includes("BEGIN CERTIFICATE")) throw new RemoteConfigError("the file named by SUPABASE_DB_CA_FILE is not a PEM certificate");
  return { pem };
}

/**
 * SUPABASE_URL under the same host policy.
 * @param {{ rehearse: boolean, env: Env }} o
 * @returns {{ url: string, secrets: string[] }}
 */
export function resolveRemoteApi({ rehearse, env }) {
  const raw = requireVar(env, "SUPABASE_URL");
  if (rehearse) {
    let host = null;
    try {
      host = normalizeHost(new URL(raw).hostname);
    } catch {
      /* refused below */
    }
    if (!host || !isLocalHost(host)) throw new RemoteConfigError("--rehearse-local needs SUPABASE_URL to name a local host");
    return { url: raw.replace(/\/+$/, ""), secrets: [raw] };
  }
  const ref = refOfUrl(raw);
  if (!ref) throw new RemoteConfigError("SUPABASE_URL is not https://<project ref>.supabase.co; for a local stand-in pass --rehearse-local");
  // Two sources naming different projects is the accident this guards against.
  const db = env.DATABASE_URL?.trim();
  if (db && !db.includes(`postgres.${ref}`)) throw new RemoteConfigError("DATABASE_URL and SUPABASE_URL do not name the same project");
  return { url: `https://${ref}.supabase.co`, secrets: [raw, ref] };
}

/** Role claim of a legacy (JWT) key, or null. @param {string} key */
export function legacyKeyRole(key) {
  try {
    return JSON.parse(Buffer.from(key.split(".")[1] ?? "", "base64url").toString("utf8")).role ?? null;
  } catch {
    return null;
  }
}

/**
 * Reads a Supabase API key and refuses one of the wrong kind (a swapped pair would make a check pass or a
 * secret travel where the public key belongs). Kinds are not checked in a rehearsal.
 * @param {Env} env @param {"SUPABASE_SECRET_KEY" | "SUPABASE_PUBLISHABLE_KEY"} name @param {boolean} rehearse
 */
export function resolveKey(env, name, rehearse) {
  const key = requireVar(env, name);
  if (rehearse) return key;
  const secret = name === "SUPABASE_SECRET_KEY";
  const ok = key.startsWith(secret ? "sb_secret_" : "sb_publishable_") || legacyKeyRole(key) === (secret ? "service_role" : "anon");
  if (!ok) throw new RemoteConfigError(`${name} is not a ${secret ? "secret (or legacy service_role)" : "publishable (or legacy anon)"} key`);
  return key;
}

/** Headers for a key: the new keys go in `apikey` only, a legacy JWT also as Bearer. @param {string} key */
export function keyHeaders(key) {
  return /** @type {Record<string, string>} */ (key.startsWith("sb_") ? { apikey: key } : { apikey: key, authorization: `Bearer ${key}` });
}
