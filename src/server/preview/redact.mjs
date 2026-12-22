// Keeps connection values out of what the *:remote commands print (scripts/db/lib/redact.mjs) and out of the answer of the
// preview checks route. Plain JavaScript without "server-only", because plain Node scripts load it as well.

const MASK = "[redacted]";

const PATTERNS = [
  [/\bpostgres(?:ql)?:\/\/\S+/gi, MASK], // connection URLs
  [/\bpostgres\.[a-z0-9]{15,}/gi, MASK], // pooler user names (postgres.<project ref>)
  [/[a-z0-9.-]+\.supabase\.(?:com|co|in|net)\b/gi, MASK], // project, pooler and storage hosts
  [/\bsb_(?:secret|publishable)_[\w-]+/g, MASK],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, MASK], // JWTs (legacy keys)
  [/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, MASK], // IPv4[:port]
  [/(?<![\w:])(?:[0-9a-f]{1,4}:){4,}[0-9a-f:]*/gi, MASK], // IPv6[:port]
  [/\b(user|role) "[^"]*"/gi, `$1 "${MASK}"`], // password authentication failed for user "..."
];

/** @typedef {(text: unknown) => string} Redactor */

/**
 * @param {(string | undefined | null)[]} [secrets] values that must never appear (also in their URL-encoded form)
 * @returns {Redactor}
 */
export function createRedactor(secrets = []) {
  /** @type {Set<string>} */
  const all = new Set();
  for (const s of secrets) {
    if (!s || s.length < 4) continue;
    all.add(s);
    all.add(encodeURIComponent(s));
  }
  const values = [...all].sort((a, b) => b.length - a.length);
  return (text) => {
    let out = String(text);
    for (const v of values) out = out.replaceAll(v, MASK);
    for (const [re, to] of PATTERNS) out = out.replace(/** @type {RegExp} */ (re), /** @type {string} */ (to));
    return out;
  };
}

/**
 * One line for an error: its code (SQLSTATE or system code) and redacted message. Never `detail`, `where`,
 * `hostname`, `address` or the stack.
 * @param {unknown} e @param {Redactor} redact
 */
export function describeError(e, redact) {
  if (e instanceof AggregateError && e.errors.length > 0) return e.errors.map((x) => describeError(x, redact)).join("; ");
  const code = /** @type {{ code?: unknown } | null} */ (e)?.code;
  const message = e instanceof Error ? e.message : String(e);
  return redact(`${typeof code === "string" ? `${code}: ` : ""}${message}`);
}
