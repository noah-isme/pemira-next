// Local-host allowlist guard (plan step 11, "Safety"). Loaded by the scripts through scripts/db/lib/local-hosts.mjs, and by
// the app's pool (./db-connection.ts), which connects without TLS to local hosts only. CommonJS without imports: the one
// form that plain Node (the scripts), Playwright, Vitest and Next all load.
//
// db:seed, db:reset, the migration runner's local mode and the test setups call assertLocalDatabase()
// before they touch a database. Every host a libpq/node-postgres client could end up connecting to is
// collected and each one must be local:
//   - the host list of a postgres:// URL (several hosts allowed: `h1:5432,h2:5433`),
//   - the `host=` and `hostaddr=` query parameters of a URL (node-postgres and libpq honour them),
//   - `host=` / `hostaddr=` in a keyword/value connection string (`host=x dbname=y`),
//   - the PGHOST and PGHOSTADDR environment variables (checked whenever set, even if a URL names a host).
// Local means: localhost, the IPv4 loopback range 127.0.0.0/8, ::1, or a Unix-socket directory (absolute path).
// There is deliberately no way to extend the list from the environment.
//
// This is separate from scripts/check-no-prod-db-host.ts, which is a denylist for one named host.
// Error messages name the source and the host only, never the full connection string (it may hold a password).

/** @typedef {{ source: string, host: string }} HostRef */
/** @typedef {Record<string, string | undefined>} Env */

class NonLocalDatabaseError extends Error {
  /** @param {HostRef[]} offending @param {string} purpose */
  constructor(offending, purpose) {
    const list = offending.map((o) => `${o.source} -> ${JSON.stringify(o.host)}`).join(", ");
    super(
      `Refusing to ${purpose}: the database host is not on the local allowlist (${list}). ` +
        "Only localhost, 127.0.0.0/8, ::1 and Unix sockets are allowed. Remote databases have their own commands (plan step 12).",
    );
    this.name = "NonLocalDatabaseError";
    this.offending = offending;
  }
}

/** @param {string} raw */
function normalizeHost(raw) {
  let h = raw.trim();
  try {
    h = decodeURIComponent(h);
  } catch {
    /* keep as is */
  }
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    h = end === -1 ? h.slice(1) : h.slice(1, end);
  } else if (!h.startsWith("/") && (h.match(/:/g) ?? []).length === 1) {
    h = h.replace(/:\d*$/, ""); // host:port (but not a bare IPv6 address)
  }
  return h.toLowerCase();
}

/** @param {string} host normalized host */
function isLocalHost(host) {
  if (host === "") return true; // libpq/node-postgres default: local socket or localhost
  if (host.startsWith("/")) return true; // Unix-socket directory
  if (host === "localhost") return true;
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  const m = host.match(/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) return m.slice(1).every((o) => Number(o) <= 255);
  return false;
}

/** Splits a comma-separated host list (libpq multi-host syntax). @param {string} v */
const splitHosts = (v) => v.split(",").map((s) => s.trim()).filter((s) => s.length > 0);

/**
 * Parses `key=value key2='quoted value'` connection strings (libpq keyword/value form).
 * @param {string} dsn
 * @returns {Record<string, string>}
 */
function parseKeywordDsn(dsn) {
  /** @type {Record<string, string>} */
  const out = {};
  const re = /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:'((?:\\.|[^'\\])*)'|(\S*))/g;
  let m;
  while ((m = re.exec(dsn)) !== null) {
    out[m[1].toLowerCase()] = m[2] !== undefined ? m[2].replace(/\\(.)/g, "$1") : m[3];
  }
  return out;
}

/**
 * Every host a connection string can resolve to.
 * @param {string} conn a postgres:// URL or a keyword/value string
 * @returns {HostRef[]}
 */
function hostsFromConnectionString(conn) {
  const v = conn.trim();
  /** @type {HostRef[]} */
  const refs = [];
  const scheme = v.match(/^([a-z][a-z0-9+.-]*):\/\//i);
  if (scheme) {
    if (!/^postgres(ql)?$/i.test(scheme[1])) {
      refs.push({ source: "URL scheme", host: scheme[1] });
      return refs;
    }
    const rest = v.slice(scheme[0].length);
    const authEnd = rest.search(/[/?#]/);
    const authority = authEnd === -1 ? rest : rest.slice(0, authEnd);
    const hostPart = authority.includes("@") ? authority.slice(authority.lastIndexOf("@") + 1) : authority;
    for (const h of splitHosts(hostPart)) refs.push({ source: "URL", host: normalizeHost(h) });
    const q = rest.indexOf("?");
    if (q !== -1) {
      const params = new URLSearchParams(rest.slice(q + 1).replace(/#.*$/, ""));
      for (const key of ["host", "hostaddr"]) {
        for (const val of params.getAll(key)) {
          for (const h of splitHosts(val)) refs.push({ source: `${key}= parameter`, host: normalizeHost(h) });
        }
      }
    }
    return refs;
  }
  if (v.includes("=")) {
    const kv = parseKeywordDsn(v);
    for (const key of ["host", "hostaddr"]) {
      if (kv[key] !== undefined) for (const h of splitHosts(kv[key])) refs.push({ source: `${key}= parameter`, host: normalizeHost(h) });
    }
    return refs;
  }
  // A bare host name.
  if (v) refs.push({ source: "host", host: normalizeHost(v) });
  return refs;
}

/** @param {{ url?: string | null, env?: Env }} input @returns {HostRef[]} */
function collectDatabaseHosts({ url, env = process.env }) {
  /** @type {HostRef[]} */
  const refs = [];
  if (url) refs.push(...hostsFromConnectionString(url));
  for (const key of ["PGHOST", "PGHOSTADDR"]) {
    const val = env[key];
    if (val && val.trim()) for (const h of splitHosts(val)) refs.push({ source: key, host: normalizeHost(h) });
  }
  return refs;
}

/**
 * Throws NonLocalDatabaseError unless every host is local.
 * @param {{ url?: string | null, env?: Env, purpose?: string }} input
 */
function assertLocalDatabase({ url, env = process.env, purpose = "use this database" }) {
  const offending = collectDatabaseHosts({ url, env }).filter((r) => !isLocalHost(r.host));
  if (offending.length > 0) throw new NonLocalDatabaseError(offending, purpose);
}

module.exports = { NonLocalDatabaseError, normalizeHost, isLocalHost, parseKeywordDsn, hostsFromConnectionString, collectDatabaseHosts, assertLocalDatabase };
