import "server-only";
import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";

/**
 * Password hashing (plan "Password hashing"): scrypt from node:crypto, the parameters encoded in the stored
 * string so they can change without invalidating existing hashes.
 *
 *   $scrypt$ln=<log2 N>,r=<r>,p=<p>$<salt, base64 no padding>$<derived key, base64 no padding>
 *
 * `maxmem` is always set from the parameters: Node's default limit (32 MiB) is reached by common settings
 * (scrypt needs 128 * N * r bytes; N=2^15, r=8 is exactly 32 MiB and is refused without it).
 * Verification only accepts parameters inside SCRYPT_BOUNDS, so a tampered row cannot make the server burn
 * memory or CPU.
 *
 * Parameters (plan step 14, docs/auth-hashing.md): chosen by the plan's rule from a measurement in a
 * container limited to one CPU (`scripts/auth/measure-scrypt.mjs`). No setting on OWASP's list fits a quarter
 * of Hobby's monthly CPU for 10,000 voters x 4 hashes, so the documented fallback applies: OWASP's r=8, p=1
 * family with the largest N that fits, N=2^15 (32 MiB, about 74 ms of CPU per hash on the measuring machine).
 *
 * Concurrency: at most PASSWORD_HASH_CONCURRENCY (default 2) derivations run at once per process; the rest
 * wait in FIFO order. scrypt runs on the libuv thread pool, which also serves `fs`, `dns.lookup` and zlib, so
 * the limit keeps threads free for unrelated requests; UV_THREADPOOL_SIZE must exceed it (src/env/schema.ts).
 * `scryptComputations()` counts every derivation (instrumentation for the throttle tests and the budget).
 */
export type ScryptParams = { ln: number; r: number; p: number };

/** Step 14's measured choice: N=2^15 (32 MiB), r=8, p=1 (docs/auth-hashing.md). */
export const DEFAULT_SCRYPT_PARAMS: ScryptParams = { ln: 15, r: 8, p: 1 };
/** Derivations allowed at once in this process (env PASSWORD_HASH_CONCURRENCY, validated at start-up). */
export const DEFAULT_HASH_CONCURRENCY = 2;
export const SCRYPT_BOUNDS = { ln: [10, 20], r: [1, 32], p: [1, 16] } as const;
const SALT_BYTES = 16;
const KEY_BYTES = 32;
const MAX_PASSWORD_BYTES = 1024;

export class PasswordHashFormatError extends Error {
  constructor(why: string) {
    super(`not a valid scrypt password hash: ${why}`);
    this.name = "PasswordHashFormatError";
  }
}

const b64 = (b: Buffer) => b.toString("base64").replace(/=+$/, "");
const fromB64 = (s: string) => Buffer.from(s, "base64");

function checkParams(p: ScryptParams) {
  for (const k of ["ln", "r", "p"] as const) {
    const [lo, hi] = SCRYPT_BOUNDS[k];
    if (!Number.isInteger(p[k]) || p[k] < lo || p[k] > hi) throw new PasswordHashFormatError(`${k}=${p[k]} outside ${lo}..${hi}`);
  }
}

/** Memory scrypt needs for N and r (128 * N * r bytes), doubled for headroom, as `maxmem`. */
export function maxmemFor(p: ScryptParams): number {
  return 2 * 128 * 2 ** p.ln * p.r;
}

// ---- instrumentation and the per-process concurrency limit (state on globalThis: one per process, also
// across Next.js hot reloads and duplicated module instances)
type HashState = { computations: number; active: number; waiting: (() => void)[]; limit: number | undefined };
const STATE_KEY = Symbol.for("pemira.auth.password");
const state: HashState = ((globalThis as Record<symbol, HashState | undefined>)[STATE_KEY] ??= {
  computations: 0,
  active: 0,
  waiting: [],
  limit: undefined,
});

/** Number of scrypt derivations started in this process (hash and verify alike). */
export function scryptComputations(): number {
  return state.computations;
}

export function hashConcurrency(): number {
  if (state.limit !== undefined) return state.limit;
  const v = Number(process.env.PASSWORD_HASH_CONCURRENCY);
  return Number.isInteger(v) && v >= 1 ? v : DEFAULT_HASH_CONCURRENCY;
}

/** Tests and benchmarks only: override the concurrency limit (undefined = back to the environment). */
export function setHashConcurrencyForTests(limit: number | undefined) {
  state.limit = limit;
}

/** A released slot passes straight to the oldest waiter, so a newcomer can never overtake it. */
async function withHashSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (state.active >= hashConcurrency()) await new Promise<void>((resolve) => state.waiting.push(resolve));
  else state.active++;
  try {
    return await fn();
  } finally {
    const next = state.waiting.shift();
    if (next) next();
    else state.active--;
  }
}

function derive(password: string, salt: Buffer, p: ScryptParams, keylen: number): Promise<Buffer> {
  const opts: ScryptOptions = { N: 2 ** p.ln, r: p.r, p: p.p, maxmem: maxmemFor(p) };
  return withHashSlot(() => {
    state.computations++;
    return new Promise<Buffer>((resolve, reject) =>
      scrypt(password.normalize("NFC"), salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key))),
    );
  });
}

function checkPassword(password: string) {
  if (typeof password !== "string" || password.length === 0) throw new TypeError("password must be a non-empty string");
  if (Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES) throw new RangeError(`password longer than ${MAX_PASSWORD_BYTES} bytes`);
}

export function encodeHash(p: ScryptParams, salt: Buffer, key: Buffer): string {
  return `$scrypt$ln=${p.ln},r=${p.r},p=${p.p}$${b64(salt)}$${b64(key)}`;
}

const HASH_RE = /^\$scrypt\$ln=(\d{1,2}),r=(\d{1,2}),p=(\d{1,2})\$([A-Za-z0-9+/]{16,88})\$([A-Za-z0-9+/]{32,88})$/;

export function parseHash(hash: string): { params: ScryptParams; salt: Buffer; key: Buffer } {
  const m = HASH_RE.exec(hash);
  if (!m) throw new PasswordHashFormatError("unrecognised format");
  const params = { ln: Number(m[1]), r: Number(m[2]), p: Number(m[3]) };
  checkParams(params);
  const salt = fromB64(m[4]);
  const key = fromB64(m[5]);
  if (salt.length < 16) throw new PasswordHashFormatError("salt shorter than 16 bytes");
  if (key.length < 32) throw new PasswordHashFormatError("key shorter than 32 bytes");
  return { params, salt, key };
}

export async function hashPassword(password: string, params: ScryptParams = DEFAULT_SCRYPT_PARAMS): Promise<string> {
  checkPassword(password);
  checkParams(params);
  const salt = randomBytes(SALT_BYTES);
  const key = await derive(password, salt, params, KEY_BYTES);
  return encodeHash(params, salt, key);
}

export type VerifyResult = { ok: boolean; needsRehash: boolean };

/**
 * Constant-time comparison of the derived key. `needsRehash` is true when the stored parameters differ from
 * `current` (rehash after a successful sign-in, step 15). A malformed stored hash throws
 * `PasswordHashFormatError`; callers treat that as a failed verification and log it.
 */
export async function verifyPassword(password: string, stored: string, current: ScryptParams = DEFAULT_SCRYPT_PARAMS): Promise<VerifyResult> {
  checkPassword(password);
  const { params, salt, key } = parseHash(stored);
  const candidate = await derive(password, salt, params, key.length);
  const ok = candidate.length === key.length && timingSafeEqual(candidate, key);
  const needsRehash = params.ln !== current.ln || params.r !== current.r || params.p !== current.p;
  return { ok, needsRehash };
}
