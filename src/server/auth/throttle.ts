import "server-only";
import { getServerEnv } from "@/env/server";
import { writeAudit } from "../audit";
import { now } from "../clock";
import { query } from "../db";
import { ApiError, serviceUnavailable, tooManyRequests } from "../http/errors";
import { verifyPassword, PasswordHashFormatError, type VerifyResult } from "./password";

/**
 * Rate limiting on `auth_throttle` (plan "Rate limiting"), for sign-in, activation, reset and TPS check-in.
 *
 * Rows are fixed windows: (bucket, key, window_start) -> count. A counter is incremented atomically with one
 * `INSERT ... ON CONFLICT DO UPDATE ... RETURNING count` BEFORE anything is verified, and the request goes on
 * only if the returned count is within the limit, so parallel attempts cannot overshoot.
 *
 * Three keys, taken in this order and stopping at the first refusal (a refused request does not consume the
 * later counters):
 *   1. pair        (identifier, IP)  strict  -> 429 RATE_LIMIT_EXCEEDED
 *   2. identifier  (all addresses)   loose   -> 429 IDENTIFIER_LOCKED; cleared early only by `adminUnlock`
 *   3. ip          (all identifiers) generous, per minute, below the global cap -> 429 RATE_LIMIT_EXCEEDED
 * Then, only for an account that has a password, one slot of the global hashing cap (per minute, whole
 * deployment) -> 503 AUTH_BUSY with Retry-After. No hash is ever computed for an unknown identifier or an
 * account without a password (`attemptPassword`).
 *
 * Statements run on the pool, outside any transaction (each increment commits at once, also when the request
 * later fails). Times come from the injectable clock.
 */
export type ThrottleAction = "signin" | "activate" | "reset" | "checkin";
export type ThrottleKind = "pair" | "identifier" | "ip";

export type ThrottleConfig = {
  pair: { limit: number; windowSeconds: number };
  identifier: { limit: number; windowSeconds: number };
  ip: { limit: number; windowSeconds: 60 };
  hashCapPerMinute: number;
};

export const ACTIONS: readonly ThrottleAction[] = ["signin", "activate", "reset", "checkin"];
export const HASH_BUCKET = "hash.global";
const HASH_KEY = "*";

/** The configuration from the validated environment (src/env/schema.ts rejects ip >= cap at start-up). */
export function throttleConfig(): ThrottleConfig {
  const env = getServerEnv();
  return {
    pair: { limit: env.AUTH_PAIR_LIMIT, windowSeconds: env.AUTH_PAIR_WINDOW_SECONDS },
    identifier: { limit: env.AUTH_IDENTIFIER_LIMIT, windowSeconds: env.AUTH_IDENTIFIER_WINDOW_SECONDS },
    ip: { limit: env.AUTH_IP_LIMIT_PER_MINUTE, windowSeconds: 60 },
    hashCapPerMinute: env.AUTH_HASH_CAP_PER_MINUTE,
  };
}

/** Same rule as the start-up check, for configurations built in code (tests, scripts). */
export function assertThrottleConfig(c: ThrottleConfig): ThrottleConfig {
  if (c.ip.limit >= c.hashCapPerMinute) throw new Error(`per-IP limit (${c.ip.limit}/min) must be lower than the global hashing cap (${c.hashCapPerMinute}/min)`);
  if (c.pair.limit >= c.identifier.limit) throw new Error(`pair limit (${c.pair.limit}) must be lower than the identifier limit (${c.identifier.limit})`);
  return c;
}

export const normaliseIdentifier = (identifier: string) => identifier.normalize("NFC").trim().toLowerCase();

export const bucketOf = (action: ThrottleAction, kind: ThrottleKind) => `${action}.${kind}`;

/**
 * The client address as Vercel reports it (`x-real-ip`, else the first `x-forwarded-for` hop). Vercel's
 * edge overwrites both, so a client cannot choose them there; elsewhere they are only as trustworthy as the
 * proxy in front. "unknown" when absent, which then shares one per-IP counter.
 */
export function clientIp(req: Request): string {
  const real = req.headers.get("x-real-ip")?.trim();
  const fwd = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  const ip = real || fwd || "unknown";
  return ip.length <= 64 ? ip : ip.slice(0, 64);
}

export function windowOf(at: Date, windowSeconds: number) {
  const ms = windowSeconds * 1000;
  const start = Math.floor(at.getTime() / ms) * ms;
  return { start: new Date(start), retryAfterSeconds: Math.max(1, Math.ceil((start + ms - at.getTime()) / 1000)) };
}

const INCREMENT = `INSERT INTO public.auth_throttle (bucket, key, window_start, count, updated_at)
VALUES ($1, $2, $3, 1, $4)
ON CONFLICT (bucket, key, window_start) DO UPDATE SET count = public.auth_throttle.count + 1, updated_at = EXCLUDED.updated_at
RETURNING count`;

/** Atomically add one to a counter and return the new count. */
export async function increment(bucket: string, key: string, windowStart: Date, at: Date): Promise<number> {
  const r = await query<{ count: number }>(INCREMENT, [bucket, key, windowStart, at]);
  return r.rows[0].count;
}

export type Refusal = { kind: ThrottleKind | "hash"; retryAfterSeconds: number };

export function refusalError(r: Refusal): ApiError {
  if (r.kind === "hash") return serviceUnavailable(r.retryAfterSeconds, "AUTH_BUSY", "Layanan masuk sedang sibuk. Coba lagi sebentar lagi.");
  if (r.kind === "identifier") {
    return new ApiError(429, "IDENTIFIER_LOCKED", "Terlalu banyak percobaan untuk akun ini. Hubungi panitia untuk membuka kunci.", undefined, {
      "Retry-After": String(r.retryAfterSeconds),
    });
  }
  return tooManyRequests(r.retryAfterSeconds);
}

/**
 * Take one attempt for (identifier, IP): the three counters in order, stopping at the first refusal.
 * Returns null when allowed, the refusal otherwise.
 */
export async function takeAttempt(action: ThrottleAction, identifier: string, ip: string, config: ThrottleConfig = throttleConfig()): Promise<Refusal | null> {
  const id = normaliseIdentifier(identifier);
  const at = now();
  const steps: { kind: ThrottleKind; key: string; limit: number; windowSeconds: number }[] = [
    { kind: "pair", key: `${id}|${ip}`, ...config.pair },
    { kind: "identifier", key: id, ...config.identifier },
    { kind: "ip", key: ip, ...config.ip },
  ];
  for (const s of steps) {
    const w = windowOf(at, s.windowSeconds);
    const count = await increment(bucketOf(action, s.kind), s.key, w.start, at);
    if (count > s.limit) return { kind: s.kind, retryAfterSeconds: w.retryAfterSeconds };
  }
  return null;
}

/** Take one slot of the global hashing cap for the current minute. Null when allowed. */
export async function takeHashSlot(config: ThrottleConfig = throttleConfig()): Promise<Refusal | null> {
  const at = now();
  const w = windowOf(at, 60);
  const count = await increment(HASH_BUCKET, HASH_KEY, w.start, at);
  return count > config.hashCapPerMinute ? { kind: "hash", retryAfterSeconds: w.retryAfterSeconds } : null;
}

/** Throwing forms for handlers. */
export async function requireAttempt(action: ThrottleAction, identifier: string, ip: string, config?: ThrottleConfig): Promise<void> {
  const r = await takeAttempt(action, identifier, ip, config);
  if (r) throw refusalError(r);
}

export async function requireHashSlot(config?: ThrottleConfig): Promise<void> {
  const r = await takeHashSlot(config);
  if (r) throw refusalError(r);
}

export type PasswordAttemptResult<A> =
  | { outcome: "ok"; account: A; needsRehash: boolean }
  | { outcome: "unknown_identifier"; account: null }
  | { outcome: "no_password"; account: A }
  | { outcome: "wrong_password"; account: A }
  | { outcome: "malformed_hash"; account: A };

/**
 * The whole guarded password check, for sign-in (step 15) and anything else that verifies a password:
 * counters (throws 429), account lookup, refusal without hashing for an unknown identifier or an account
 * without a password, global hashing cap (throws 503), then one scrypt verification.
 * `findAccount` receives the normalised identifier.
 */
export async function attemptPassword<A extends { password_hash: string | null }>(input: {
  action: ThrottleAction;
  identifier: string;
  ip: string;
  password: string;
  findAccount: (normalisedIdentifier: string) => Promise<A | null>;
  config?: ThrottleConfig;
  onMalformedHash?: (account: A, err: PasswordHashFormatError) => void;
}): Promise<PasswordAttemptResult<A>> {
  const config = input.config ?? throttleConfig();
  await requireAttempt(input.action, input.identifier, input.ip, config);
  const account = await input.findAccount(normaliseIdentifier(input.identifier));
  if (!account) return { outcome: "unknown_identifier", account: null };
  if (!account.password_hash) return { outcome: "no_password", account };
  await requireHashSlot(config);
  let v: VerifyResult;
  try {
    v = await verifyPassword(input.password, account.password_hash);
  } catch (e) {
    if (e instanceof PasswordHashFormatError) {
      (input.onMalformedHash ?? ((_a, err) => console.error(`[auth] stored password hash rejected: ${err.message}`)))(account, e);
      return { outcome: "malformed_hash", account };
    }
    throw e;
  }
  return v.ok ? { outcome: "ok", account, needsRehash: v.needsRehash } : { outcome: "wrong_password", account };
}

/**
 * Admin unlock: clears the identifier-wide counters (every action, every window) and the identifier's pair
 * counters, and writes one audit row naming the admin. Returns the number of counter rows removed.
 * The per-IP counters and the global cap are not touched.
 */
export async function adminUnlock(identifier: string, actorAccountId: number, requestId?: string): Promise<number> {
  const id = normaliseIdentifier(identifier);
  const r = await query(
    `DELETE FROM public.auth_throttle
      WHERE (bucket = ANY($1::text[]) AND key = $3)
         OR (bucket = ANY($2::text[]) AND left(key, length($3) + 1) = $3 || '|')`,
    [ACTIONS.map((a) => bucketOf(a, "identifier")), ACTIONS.map((a) => bucketOf(a, "pair")), id],
  );
  await writeAudit(null, {
    actorAccountId,
    action: "auth.throttle.unlock",
    entityType: "identifier",
    entityId: id,
    requestId: requestId ?? null,
    metadata: { rows_removed: r.rowCount ?? 0 },
  });
  return r.rowCount ?? 0;
}

/** Whether the identifier is locked for `action` right now (for the admin page). */
export async function identifierLocked(action: ThrottleAction, identifier: string, config: ThrottleConfig = throttleConfig()): Promise<boolean> {
  const w = windowOf(now(), config.identifier.windowSeconds);
  const r = await query<{ count: number }>(`SELECT count FROM public.auth_throttle WHERE bucket = $1 AND key = $2 AND window_start = $3`, [
    bucketOf(action, "identifier"),
    normaliseIdentifier(identifier),
    w.start,
  ]);
  return (r.rows[0]?.count ?? 0) >= config.identifier.limit;
}

/** Remove windows that have ended (for the daily cron, step 23). Returns the number of rows removed. */
export async function pruneThrottle(config: ThrottleConfig = throttleConfig()): Promise<number> {
  const longest = Math.max(config.pair.windowSeconds, config.identifier.windowSeconds, 60);
  const r = await query(`DELETE FROM public.auth_throttle WHERE window_start < $1`, [new Date(now().getTime() - longest * 1000)]);
  return r.rowCount ?? 0;
}
