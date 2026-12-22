import "server-only";
import { ACCOUNT_HEADER, ACCOUNT_MISMATCH } from "@/config/access";
import { now } from "../clock";
import { query } from "../db";
import { ApiError, forbidden } from "../http/errors";
import { ACCESS_COOKIE, verifyAccessToken, type AccessClaims, type UserRole } from "./token";

/**
 * `requireAuth(request, roles)`: the first line of every protected Route Handler (plan "Sessions").
 *
 *   const me = await requireAuth(req, "admin");
 *
 * 1. The access token is read from the `pemira_access` cookie and from nothing else (no `Authorization`
 *    header, no query string). Missing: 401 UNAUTHORIZED; expired: 401 TOKEN_EXPIRED; anything else wrong
 *    (signature, algorithm, claims): 401 INVALID_TOKEN. Codes and messages are Go's
 *    (`pemira-api/internal/http/middleware/auth.go`, goldens `auth.me.anon`, `auth.me.bad-token`).
 * 2. One indexed query checks that the token's session exists, is unrevoked and
 *    unexpired, and that its account is active: otherwise 401 SESSION_REVOKED. A deactivated account or a
 *    revoked session is therefore refused on the next request (register DEV-R1, DEV-S4).
 * 3. The page's account: the tabs of a browser share their cookies, so the session may belong to someone who signed in
 *    over the account a page still shows. A request that names another account in `X-Expected-Account`, or a write
 *    that names none, is refused with 409 ACCOUNT_MISMATCH, before the handler reads, locks or writes anything. The
 *    header only confirms: who acts is always the session's account (register DEV-S8).
 * 4. The role comes from that row, not from the token (a demotion takes effect at once), and is checked
 *    against one of Go's four role variants, with Go's 403 messages, or an explicit role list.
 */
export type RoleVariant = "any" | "student" | "admin" | "tpsOperator" | "adminOrTpsOperator";

const VARIANTS: Record<Exclude<RoleVariant, "any">, { roles: readonly UserRole[]; message: string }> = {
  // AuthStudentOnly
  student: { roles: ["STUDENT"], message: "Akses ditolak. Hanya untuk mahasiswa." },
  // AuthAdminOnly
  admin: { roles: ["ADMIN", "SUPER_ADMIN"], message: "Akses ditolak. Hanya untuk admin." },
  // AuthTPSOperatorOnly
  tpsOperator: { roles: ["TPS_OPERATOR", "ADMIN", "SUPER_ADMIN"], message: "Akses ditolak. Hanya untuk operator TPS atau admin." },
  // AuthAdminOrTPSOperator
  adminOrTpsOperator: { roles: ["ADMIN", "SUPER_ADMIN", "TPS_OPERATOR"], message: "Akses ditolak." },
};

export type Principal = {
  accountId: number;
  role: UserRole;
  sessionId: number;
  voterId: number | null;
  tpsId: number | null;
  lecturerId: number | null;
  staffId: number | null;
  claims: AccessClaims;
};

export const missingToken = () => new ApiError(401, "UNAUTHORIZED", "Missing authorization header.");
export const expiredToken = () => new ApiError(401, "TOKEN_EXPIRED", "Token sudah kadaluarsa.");
export const invalidToken = () => new ApiError(401, "INVALID_TOKEN", "Token tidak valid.");
export const sessionRevoked = () => new ApiError(401, "SESSION_REVOKED", "Sesi sudah berakhir. Silakan masuk kembali.");

const accountMismatch = () =>
  new ApiError(409, ACCOUNT_MISMATCH, "Permintaan ini ditolak karena akun yang masuk di browser ini bukan akun halaman ini. Muat ulang halaman.");

const READS = new Set(["GET", "HEAD"]);

/** Step 3. A read may leave the header out: images, downloads and the question who is signed in have no page to speak for. */
function assertPageAccount(req: Request, accountId: number): void {
  const expected = req.headers.get(ACCOUNT_HEADER);
  if (expected ? expected !== String(accountId) : !READS.has(req.method)) throw accountMismatch();
}

/** The value of the named cookie (the first one if the header repeats it), or null. */
export function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0 || part.slice(0, eq).trim() !== name) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

type SessionRow = {
  id: number;
  role: UserRole;
  voter_id: number | null;
  tps_id: number | null;
  lecturer_id: number | null;
  staff_id: number | null;
};

/** The single query of step 2: index lookups of the session and its account (primary keys). Exported for the plan test. */
export const SESSION_CHECK_SQL = `SELECT a.id, a.role::text AS role, a.voter_id, a.tps_id, a.lecturer_id, a.staff_id
  FROM public.user_sessions s
  JOIN public.user_accounts a ON a.id = s.user_id
 WHERE s.id = $1 AND s.user_id = $2 AND s.revoked_at IS NULL AND s.expires_at > $3 AND a.is_active`;

export async function requireAuth(req: Request, roles: RoleVariant | readonly UserRole[] = "any"): Promise<Principal> {
  const token = readCookie(req, ACCESS_COOKIE);
  if (!token) throw missingToken();
  const at = now();
  const v = await verifyAccessToken(token, { at });
  if (!v.ok) throw v.reason === "expired" ? expiredToken() : invalidToken();
  const { rows } = await query<SessionRow>(SESSION_CHECK_SQL, [v.claims.sid, v.claims.sub, at]);
  const row = rows[0];
  if (!row) throw sessionRevoked();
  assertPageAccount(req, row.id);

  if (roles !== "any") {
    const rule = typeof roles === "string" ? VARIANTS[roles] : { roles, message: "Akses ditolak." };
    if (!rule.roles.includes(row.role)) throw forbidden("FORBIDDEN", rule.message);
  }
  return {
    accountId: row.id,
    role: row.role,
    sessionId: v.claims.sid,
    voterId: row.voter_id,
    tpsId: row.tps_id,
    lecturerId: row.lecturer_id,
    staffId: row.staff_id,
    claims: v.claims,
  };
}
