import "server-only";
import { errors, jwtVerify, SignJWT } from "jose";
import { getServerEnv } from "@/env/server";
import { now } from "../clock";

/**
 * Access tokens (plan "Sessions"): HS256 JWTs signed with JWT_SECRET by `jose`, 15 minutes, carried in the
 * `pemira_access` cookie (step 15 sets it). The claims are the Go API's (`pemira-api/internal/auth/jwt.go`):
 * numeric `sub` (account id), `role`, `iat`, `exp`, and the optional `voter_id`, `tps_id`, `lecturer_id`,
 * `staff_id`; plus `sid`, the `user_sessions.id` the token belongs to, so `requireAuth` can refuse a token
 * of a revoked session on the next request.
 *
 * Verification accepts only HS256 (never `none`, never another HMAC size), checks the signature before the
 * claims (so an expired token with a bad signature is INVALID, as in Go), and validates every claim's type.
 */
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const ACCESS_COOKIE = "pemira_access";
export const REFRESH_COOKIE = "pemira_refresh";

export const USER_ROLES = [
  "ADMIN",
  "PANITIA",
  "KETUA_TPS",
  "OPERATOR_PANEL",
  "VIEWER",
  "STUDENT",
  "TPS_OPERATOR",
  "SUPER_ADMIN",
  "LECTURER",
  "STAFF",
] as const;
export type UserRole = (typeof USER_ROLES)[number];

export type AccessClaims = {
  sub: number;
  role: UserRole;
  sid: number;
  iat: number;
  exp: number;
  voter_id?: number;
  tps_id?: number;
  lecturer_id?: number;
  staff_id?: number;
};

export type TokenSubject = {
  id: number;
  role: UserRole;
  voterId?: number | null;
  tpsId?: number | null;
  lecturerId?: number | null;
  staffId?: number | null;
};

export type VerifyTokenResult = { ok: true; claims: AccessClaims } | { ok: false; reason: "expired" | "invalid" };

const OPTIONAL_IDS = ["voter_id", "tps_id", "lecturer_id", "staff_id"] as const;
const keyCache = new Map<string, Uint8Array>();

function key(secret?: string): Uint8Array {
  const s = secret ?? getServerEnv().JWT_SECRET;
  let k = keyCache.get(s);
  if (!k) {
    k = new TextEncoder().encode(s);
    keyCache.clear();
    keyCache.set(s, k);
  }
  return k;
}

const isId = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

export async function signAccessToken(
  subject: TokenSubject,
  sessionId: number,
  opts: { ttlSeconds?: number; at?: Date; secret?: string } = {},
): Promise<string> {
  if (!isId(subject.id) || !isId(sessionId)) throw new TypeError("account id and session id must be positive integers");
  const iat = Math.floor((opts.at ?? now()).getTime() / 1000);
  const payload: Record<string, number | string> = {
    sub: subject.id,
    role: subject.role,
    sid: sessionId,
    iat,
    exp: iat + (opts.ttlSeconds ?? ACCESS_TOKEN_TTL_SECONDS),
  };
  if (subject.voterId) payload.voter_id = subject.voterId;
  if (subject.tpsId) payload.tps_id = subject.tpsId;
  if (subject.lecturerId) payload.lecturer_id = subject.lecturerId;
  if (subject.staffId) payload.staff_id = subject.staffId;
  // `sub` is numeric as in Go; jose's types say string, its runtime accepts any JSON value in the payload.
  return new SignJWT(payload as unknown as import("jose").JWTPayload).setProtectedHeader({ alg: "HS256", typ: "JWT" }).sign(key(opts.secret));
}

export async function verifyAccessToken(token: string, opts: { at?: Date; secret?: string } = {}): Promise<VerifyTokenResult> {
  if (typeof token !== "string" || token.length === 0 || token.length > 4096) return { ok: false, reason: "invalid" };
  let payload: Record<string, unknown>;
  try {
    ({ payload } = await jwtVerify(token, key(opts.secret), {
      algorithms: ["HS256"],
      currentDate: opts.at ?? now(),
      requiredClaims: ["sub", "role", "sid", "iat", "exp"],
    }));
  } catch (e) {
    if (e instanceof errors.JWTExpired) return { ok: false, reason: "expired" };
    return { ok: false, reason: "invalid" };
  }
  const { sub, role, sid, iat, exp } = payload;
  if (!isId(sub) || !isId(sid) || typeof role !== "string" || !(USER_ROLES as readonly string[]).includes(role)) return { ok: false, reason: "invalid" };
  if (typeof iat !== "number" || typeof exp !== "number") return { ok: false, reason: "invalid" };
  const claims: AccessClaims = { sub, role: role as UserRole, sid, iat, exp };
  for (const k of OPTIONAL_IDS) {
    const v = payload[k];
    if (v === undefined) continue;
    if (!isId(v)) return { ok: false, reason: "invalid" };
    claims[k] = v;
  }
  return { ok: true, claims };
}
