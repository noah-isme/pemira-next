import "server-only";
import { isIP } from "node:net";
import { writeAudit } from "../audit";
import { now } from "../clock";
import { query, withTx, type Tx } from "../db";
import { ApiError, forbidden, unauthorized } from "../http/errors";
import { lockAccounts, lockSessionsOfAccounts } from "../locks";
import type { SessionCookies } from "./cookies";
import { hashPassword } from "./password";
import { issueRefreshToken, parseRefreshToken, refreshTokenDigest, successorOf, type RefreshToken } from "./refresh-token";
import { attemptPassword, takeHashSlot } from "./throttle";
import { signAccessToken, verifyAccessToken, type UserRole } from "./token";
import { loadAuthUser, type AuthUser } from "./user";

/**
 * The session service (plan "Sessions"): sign-in, refresh with rotation, logout.
 *
 * One `user_sessions` row per sign-in; rotation updates that row, so the access token's `sid` stays valid.
 * Every write locks the account row first and then the account's unrevoked sessions (the lock table's last two
 * columns), so sign-ins, refreshes, logouts and password changes of one account run one after another.
 */
const HOUR_MS = 3_600_000;
export const VOTER_REFRESH_TTL_MS = 24 * HOUR_MS;
export const STAFF_REFRESH_TTL_MS = 7 * 24 * HOUR_MS;
/** How long the token a rotation replaced still gets the same answer as the rotation (concurrent tabs). */
export const REFRESH_GRACE_MS = 10_000;

const VOTER_ROLES: readonly UserRole[] = ["STUDENT", "LECTURER", "STAFF"];
const isVoter = (role: UserRole) => VOTER_ROLES.includes(role);
const refreshTtlMs = (role: UserRole) => (isVoter(role) ? VOTER_REFRESH_TTL_MS : STAFF_REFRESH_TTL_MS);

export const invalidCredentials = () => unauthorized("INVALID_CREDENTIALS", "Username atau password salah.");
export const inactiveAccount = () => forbidden("USER_INACTIVE", "Akun tidak aktif.");
export const invalidRefreshToken = () => unauthorized("INVALID_REFRESH_TOKEN", "Refresh token tidak valid atau sudah kadaluarsa.");

type AccountRow = {
  id: number;
  role: UserRole;
  is_active: boolean;
  password_hash: string | null;
  voter_id: number | null;
  tps_id: number | null;
  lecturer_id: number | null;
  staff_id: number | null;
};
const ACCOUNT_COLUMNS = "id, role::text AS role, is_active, password_hash, voter_id, tps_id, lecturer_id, staff_id";

async function lockAccount(tx: Tx, accountId: number): Promise<AccountRow | null> {
  await lockAccounts(tx, [accountId]);
  return (await tx.query<AccountRow>(`SELECT ${ACCOUNT_COLUMNS} FROM public.user_accounts WHERE id = $1`, [accountId])).rows[0] ?? null;
}

async function cookiesFor(a: AccountRow, refresh: RefreshToken, expiresAt: Date): Promise<SessionCookies> {
  const accessToken = await signAccessToken(
    { id: a.id, role: a.role, voterId: a.voter_id, tpsId: a.tps_id, lecturerId: a.lecturer_id, staffId: a.staff_id },
    refresh.sessionId,
  );
  return { accessToken, refreshToken: refresh.token, expiresAt, persistent: !isVoter(a.role) };
}

// ------------------------------------------------------------------------------------------ sign-in

/**
 * The session limit of a voter: `online_max_sessions_per_voter` is a setting of an election, so the strictest
 * value among the elections the voter is enrolled in whose voting has not ended. Null: no limit.
 */
async function sessionLimit(tx: Tx, a: AccountRow, at: Date): Promise<number | null> {
  if (!isVoter(a.role) || a.voter_id === null) return null;
  const { rows } = await tx.query<{ max: number | null }>(
    `SELECT min(e.online_max_sessions_per_voter) AS max
       FROM public.election_voters ev JOIN public.elections e ON e.id = ev.election_id
      WHERE ev.voter_id = $1 AND e.status <> 'ARCHIVED' AND e.admin_closed_at IS NULL
        AND (e.voting_end_at IS NULL OR e.voting_end_at > $2)`,
    [a.voter_id, at],
  );
  const max = rows[0].max;
  return max === null ? null : Math.max(1, max);
}

export type SignInInput = { username: string; password: string; ip: string; userAgent: string | null };

/**
 * Sign in. Order: throttle counters; unknown identifier or an account without a password refused before any
 * hashing (the same 401 as a wrong password); inactive account refused as in Go (403, also before hashing);
 * global hashing cap; one scrypt verification. Then one transaction: re-check the account under its lock,
 * revoke the oldest sessions beyond the limit, create the session.
 */
export async function signIn(input: SignInInput): Promise<{ user: AuthUser; cookies: SessionCookies }> {
  const attempt = await attemptPassword({
    action: "signin",
    identifier: input.username,
    ip: input.ip,
    password: input.password,
    findAccount: async (normalised) => {
      const account = await findAccountByUsername(input.username.trim(), normalised);
      if (account?.password_hash && !account.is_active) throw inactiveAccount();
      return account;
    },
  });
  if (attempt.outcome !== "ok") throw invalidCredentials();
  const verified = attempt.account;
  // The extra hash counts against the global cap like any other; when it is used up, the next sign-in rehashes.
  const rehashed = attempt.needsRehash && !(await takeHashSlot()) ? await hashPassword(input.password) : null;

  return withTx(async (tx) => {
    const a = await lockAccount(tx, verified.id);
    // A password change or a deactivation that committed after the verification wins.
    if (!a || a.password_hash !== verified.password_hash) throw invalidCredentials();
    if (!a.is_active) throw inactiveAccount();
    await lockSessionsOfAccounts(tx, [a.id], { unrevokedOnly: true });
    const at = now();
    const limit = await sessionLimit(tx, a, at);
    await tx.query(
      `UPDATE public.user_sessions SET revoked_at = $2
        WHERE user_id = $1 AND revoked_at IS NULL
          AND (expires_at <= $2 OR ($3::int IS NOT NULL AND id NOT IN (
                SELECT id FROM public.user_sessions
                 WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > $2
                 ORDER BY id DESC LIMIT $3::int - 1)))`,
      [a.id, at, limit],
    );
    const expiresAt = new Date(at.getTime() + refreshTtlMs(a.role));
    // The token contains the session id, so the id comes first.
    const { rows } = await tx.query<{ id: number }>(`SELECT nextval(pg_get_serial_sequence('public.user_sessions', 'id')) AS id`);
    const refresh = issueRefreshToken(rows[0].id);
    await tx.query(
      `INSERT INTO public.user_sessions (id, user_id, refresh_token_hash, user_agent, ip_address, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [refresh.sessionId, a.id, refreshTokenDigest(refresh), input.userAgent?.slice(0, 512) || null, inetOrNull(input.ip), at, expiresAt],
    );
    await tx.query(
      `UPDATE public.user_accounts
          SET last_login_at = $2, login_count = coalesce(login_count, 0) + 1, updated_at = $2, password_hash = coalesce($3, password_hash)
        WHERE id = $1`,
      [a.id, at, rehashed],
    );
    const user = await loadAuthUser(tx, a.id);
    if (!user) throw invalidCredentials();
    return { user, cookies: await cookiesFor(a, refresh, expiresAt) };
  });
}

/** Go matches the username exactly; the normalised spelling is accepted as well. */
export async function findAccountByUsername(exact: string, normalised: string): Promise<AccountRow | null> {
  const { rows } = await query<AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS} FROM public.user_accounts WHERE username = ANY($1::text[]) ORDER BY (username = $2) DESC LIMIT 1`,
    [[exact, normalised], exact],
  );
  return rows[0] ?? null;
}

const inetOrNull = (ip: string) => (isIP(ip) && !ip.includes("%") ? ip : null);

// ------------------------------------------------------------------------------------------ refresh

type SessionRow = {
  refresh_token_hash: string;
  previous_token_hash: string | null;
  rotated_at: Date | null;
  expires_at: Date;
  revoked_at: Date | null;
};
type RefreshOutcome = { ok: true; cookies: SessionCookies } | { ok: false; error: ApiError };

/**
 * Exchange a refresh token. Under the account's lock:
 * - the current token: rotated (the row gets its successor's digest and a new expiry). If it was itself issued
 *   by a rotation less than the grace window ago it is kept, so a window never contains two rotations and the
 *   grace below always covers the only token replaced in it;
 * - the token replaced by the last rotation, within the grace window: the same successor again;
 * - any other token of this session that this server issued: a replay. Every session of the account is revoked;
 * - a revoked or expired session, or anything else: 401.
 */
export async function refreshSession(raw: string | null, requestId?: string): Promise<SessionCookies> {
  const presented = parseRefreshToken(raw);
  if (!presented) throw invalidRefreshToken();
  // The outcome is returned, not thrown: a replay's revocations must commit.
  const r = await withTx((tx) => refreshInTx(tx, presented, requestId));
  if (!r.ok) throw r.error;
  return r.cookies;
}

async function refreshInTx(tx: Tx, presented: RefreshToken, requestId?: string): Promise<RefreshOutcome> {
  const invalid: RefreshOutcome = { ok: false, error: invalidRefreshToken() };
  const owner = await tx.query<{ user_id: number }>(`SELECT user_id FROM public.user_sessions WHERE id = $1`, [presented.sessionId]);
  if (!owner.rows[0]) return invalid;
  const a = await lockAccount(tx, owner.rows[0].user_id);
  if (!a) return invalid;
  await lockSessionsOfAccounts(tx, [a.id], { unrevokedOnly: true });
  const { rows } = await tx.query<SessionRow>(
    `SELECT refresh_token_hash, previous_token_hash, rotated_at, expires_at, revoked_at FROM public.user_sessions WHERE id = $1`,
    [presented.sessionId],
  );
  const s = rows[0];
  const at = now(); // after the lock: a request that waited behind a rotation compares with the time it got in
  if (!s || s.revoked_at || s.expires_at <= at) return invalid;
  if (!a.is_active) return { ok: false, error: inactiveAccount() };

  const digest = refreshTokenDigest(presented);
  const inGrace = s.rotated_at !== null && at.getTime() - s.rotated_at.getTime() <= REFRESH_GRACE_MS;
  const next = successorOf(presented);
  if (digest === s.refresh_token_hash) {
    if (inGrace) return { ok: true, cookies: await cookiesFor(a, presented, s.expires_at) };
    const expiresAt = new Date(at.getTime() + refreshTtlMs(a.role));
    await tx.query(
      `UPDATE public.user_sessions SET refresh_token_hash = $2, previous_token_hash = $3, rotated_at = $4, expires_at = $5 WHERE id = $1`,
      [presented.sessionId, refreshTokenDigest(next), digest, at, expiresAt],
    );
    return { ok: true, cookies: await cookiesFor(a, next, expiresAt) };
  }
  if (inGrace && digest === s.previous_token_hash) return { ok: true, cookies: await cookiesFor(a, next, s.expires_at) };

  const revoked = await tx.query(`UPDATE public.user_sessions SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL`, [a.id, at]);
  await writeAudit(tx, {
    action: "auth.refresh.replay",
    entityType: "account",
    entityId: a.id,
    requestId: requestId ?? null,
    metadata: { session_id: presented.sessionId, sessions_revoked: revoked.rowCount ?? 0 },
  });
  return invalid;
}

// ------------------------------------------------------------------------------------------ logout

/**
 * Revoke the session the request presents: by its access token, or by its refresh token when the access token
 * has expired. Unknown or already revoked sessions are not an error (the caller is signed out either way).
 */
export async function logout(accessToken: string | null, refreshToken: string | null): Promise<void> {
  const access = accessToken ? await verifyAccessToken(accessToken) : null;
  const ids = new Set<number>();
  if (access?.ok) ids.add(access.claims.sid);
  const refresh = parseRefreshToken(refreshToken);
  if (refresh) ids.add(refresh.sessionId);
  if (ids.size === 0) return;
  await withTx(async (tx) => {
    const { rows } = await tx.query<{ user_id: number }>(`SELECT DISTINCT user_id FROM public.user_sessions WHERE id = ANY($1::bigint[])`, [[...ids]]);
    const accounts = rows.map((r) => r.user_id);
    if (accounts.length === 0) return;
    await lockAccounts(tx, accounts);
    await lockSessionsOfAccounts(tx, accounts, { unrevokedOnly: true });
    await tx.query(`UPDATE public.user_sessions SET revoked_at = $2 WHERE id = ANY($1::bigint[]) AND revoked_at IS NULL`, [[...ids], now()]);
  });
}
