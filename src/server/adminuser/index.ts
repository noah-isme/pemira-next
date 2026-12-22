import "server-only";
import { hashPassword } from "../auth/password";
import { writeAudit } from "../audit";
import { revokeLiveCodes } from "../auth/account-codes";
import { now } from "../clock";
import { query, sqlState, withTx, type Tx } from "../db";
import { badRequest, conflict, notFound } from "../http/errors";
import { lockAccounts, lockSessionsOfAccounts } from "../locks";
import { lockAccountForDelete } from "../tps/admin";

/**
 * Admin user management (port of pemira-api/internal/adminuser).
 *
 * Credentials (plan "Accounts"): a staff account gets its password from the admin here. A voter's account never
 * does: voters set theirs with a committee-issued single-use code, so an admin never knows it. Creating an
 * account with a voter role or link, and resetting a voter account's password, are refused (DEV-U1, DEV-U2).
 * A password reset or deactivation revokes the account's sessions.
 */
const ROLES = new Set(["ADMIN", "SUPER_ADMIN", "TPS_OPERATOR", "STUDENT", "LECTURER", "STAFF", "PANITIA", "KETUA_TPS", "OPERATOR_PANEL", "VIEWER"]);
const VOTER_ROLES = new Set(["STUDENT", "LECTURER", "STAFF"]);
const MAX_LIMIT = 100;

export type Actor = { accountId: number; sessionId: number; requestId: string };

type Row = {
  id: number;
  username: string;
  email: string | null;
  full_name: string;
  role: string;
  voter_id: number | null;
  tps_id: number | null;
  lecturer_id: number | null;
  staff_id: number | null;
  is_active: boolean;
  last_login_at: Date | null;
  login_count: number | null;
  created_at: Date;
  updated_at: Date;
};

const COLUMNS =
  "id, username, email, full_name, role::text AS role, voter_id, tps_id, lecturer_id, staff_id, is_active, last_login_at, login_count, created_at, updated_at";

/** Go's `User` JSON: absent ids, login time and count are left out; no email is "". */
function toUser(r: Row) {
  const optional = Object.fromEntries(
    (["voter_id", "tps_id", "lecturer_id", "staff_id", "last_login_at", "login_count"] as const).filter((k) => r[k] !== null).map((k) => [k, r[k]]),
  );
  return {
    id: r.id,
    username: r.username,
    email: r.email ?? "",
    full_name: r.full_name,
    role: r.role,
    ...optional,
    is_active: r.is_active,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

const userNotFound = () => notFound("NOT_FOUND", "User tidak ditemukan");
const invalidCreate = () => badRequest("VALIDATION_ERROR", "Data tidak valid atau role tidak diperbolehkan");
const duplicate = () => conflict("DUPLICATE", "Username atau email sudah digunakan");

const audit = (actor: Actor, action: string, userId: number, metadata: Record<string, unknown> = {}) => ({
  actorAccountId: actor.accountId,
  requestId: actor.requestId,
  action,
  entityType: "user_account",
  entityId: userId,
  metadata,
});

export async function listUsers(f: { search: string; role: string; active: boolean | null; page: number; limit: number }) {
  const where = ["true"];
  const params: unknown[] = [];
  const bind = (v: unknown) => `$${params.push(v)}`;
  if (f.search) {
    const p = bind(`%${f.search}%`);
    where.push(`(username ILIKE ${p} OR email ILIKE ${p} OR full_name ILIKE ${p})`);
  }
  // Compared as text: an unknown role matches nothing (Go: 500).
  if (f.role) where.push(`role::text = ${bind(f.role)}`);
  if (f.active !== null) where.push(`is_active = ${bind(f.active)}`);
  const clause = where.join(" AND ");
  const limit = Math.min(f.limit, MAX_LIMIT);
  const total = (await query<{ n: number }>(`SELECT count(*) AS n FROM user_accounts WHERE ${clause}`, params)).rows[0].n;
  const offset = (BigInt(f.page) - BigInt(1)) * BigInt(limit);
  const { rows } = await query<Row>(
    `SELECT ${COLUMNS} FROM user_accounts WHERE ${clause} ORDER BY updated_at DESC, id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset.toString()],
  );
  return { items: rows.length > 0 ? rows.map(toUser) : null, page: f.page, limit, total_items: total, total_pages: Math.ceil(total / limit) };
}

export async function getUser(id: number) {
  const row = (await query<Row>(`SELECT ${COLUMNS} FROM user_accounts WHERE id = $1`, [id])).rows[0];
  if (!row) throw userNotFound();
  return toUser(row);
}

export type Links = { voter_id?: number; tps_id?: number; lecturer_id?: number; staff_id?: number };

function mapWrite(e: unknown): never {
  if (sqlState(e) === "23505") throw duplicate();
  if (sqlState(e) === "23503") throw badRequest("VALIDATION_ERROR", "Data rujukan tidak ditemukan.");
  throw e;
}

export async function createUser(
  input: Links & { username: string; email: string; full_name: string; role: string; password: string; is_active: boolean },
  actor: Actor,
) {
  const { username, email, full_name, role, password, is_active } = input;
  if (!username || !password || !full_name || !email || !ROLES.has(role)) throw invalidCreate();
  if (VOTER_ROLES.has(role) || input.voter_id !== undefined) {
    throw badRequest("VALIDATION_ERROR", "Akun pemilih berasal dari DPT dan diaktifkan dengan kode.");
  }
  const hash = await hashPassword(password);
  try {
    return await withTx(async (tx) => {
      const row = (
        await tx.query<Row>(
          `INSERT INTO user_accounts (username, email, full_name, password_hash, role, tps_id, lecturer_id, staff_id, is_active, activated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING ${COLUMNS}`,
          [username, email, full_name, hash, role, input.tps_id ?? null, input.lecturer_id ?? null, input.staff_id ?? null, is_active, now()],
        )
      ).rows[0];
      await writeAudit(tx, audit(actor, "user.create", row.id, { role }));
      return toUser(row);
    });
  } catch (e) {
    return mapWrite(e);
  }
}

/** Every session of the account except the acting admin's own one. Accounts first, then sessions (lock table). */
async function revokeSessions(tx: Tx, userId: number, keepSessionId: number): Promise<void> {
  const ids = await lockSessionsOfAccounts(tx, [userId], { unrevokedOnly: true });
  const revoke = ids.filter((id) => id !== keepSessionId);
  if (revoke.length > 0) await tx.query("UPDATE user_sessions SET revoked_at = $2 WHERE id = ANY($1::bigint[])", [revoke, now()]);
}

export type UserPatch = Links & { email?: string; full_name?: string; role?: string; is_active?: boolean };

/** Column names of a patch, in a fixed order (the only ones that reach SQL). */
const PATCHABLE = ["email", "full_name", "role", "voter_id", "tps_id", "lecturer_id", "staff_id", "is_active"] as const;

export async function updateUser(id: number, patch: UserPatch, actor: Actor) {
  if (patch.role !== undefined && !ROLES.has(patch.role)) throw badRequest("VALIDATION_ERROR", "Role tidak valid");
  const columns = PATCHABLE.filter((k) => patch[k] !== undefined);
  if (columns.length === 0) return getUser(id);
  // No email is NULL, not "" (unique over non-null values).
  const values = columns.map((k) => (k === "email" ? patch.email || null : patch[k]));
  try {
    return await withTx(async (tx) => {
      if ((await lockAccounts(tx, [id])).length === 0) throw userNotFound();
      const before = (await tx.query<{ role: string; voter_id: number | null }>("SELECT role::text AS role, voter_id FROM user_accounts WHERE id = $1", [id])).rows[0];
      const row = (
        await tx.query<Row>(
          `UPDATE user_accounts SET ${columns.map((c, i) => `${c} = $${i + 3}`).join(", ")}, updated_at = $2 WHERE id = $1 RETURNING ${COLUMNS}`,
          [id, now(), ...values],
        )
      ).rows[0];
      if (patch.is_active === false) await revokeSessions(tx, id, actor.sessionId);
      // A code handed to a voter must not set the password of an operator's or admin's account, or of another voter's.
      const codes = row.role !== before.role || row.voter_id !== before.voter_id ? await revokeLiveCodes(tx, [id]) : 0;
      await writeAudit(tx, audit(actor, "user.update", id, { fields: columns, ...(codes > 0 ? { codes_revoked: codes } : {}) }));
      return toUser(row);
    });
  } catch (e) {
    return mapWrite(e);
  }
}

export async function resetPassword(id: number, password: string, actor: Actor): Promise<void> {
  if (!password.trim() || Buffer.byteLength(password, "utf8") < 6 || Buffer.byteLength(password, "utf8") > 1024) {
    throw badRequest("VALIDATION_ERROR", "Password baru tidak valid");
  }
  const refuseVoter = (a: { role: string; voter_id: number | null } | undefined) => {
    if (!a) throw userNotFound();
    if (a.voter_id !== null || VOTER_ROLES.has(a.role)) {
      throw conflict("VOTER_ACCOUNT", "Password pemilih tidak dapat diatur admin. Terbitkan kode reset.");
    }
  };
  const account = "SELECT role::text AS role, voter_id FROM user_accounts WHERE id = $1";
  refuseVoter((await query<{ role: string; voter_id: number | null }>(account, [id])).rows[0]);
  const hash = await hashPassword(password);
  await withTx(async (tx) => {
    await lockAccounts(tx, [id]);
    refuseVoter((await tx.query<{ role: string; voter_id: number | null }>(account, [id])).rows[0]);
    await tx.query("UPDATE user_accounts SET password_hash = $2, activated_at = coalesce(activated_at, $3), updated_at = $3 WHERE id = $1", [id, hash, now()]);
    await revokeSessions(tx, id, actor.sessionId);
    await writeAudit(tx, audit(actor, "user.password_reset", id));
  });
}

export const setActive = (id: number, active: boolean, actor: Actor) => updateUser(id, { is_active: active }, actor);

export async function deleteUser(id: number, actor: Actor): Promise<void> {
  try {
    await withTx(async (tx) => {
      await lockAccountForDelete(tx, id);
      const gone = await tx.query("DELETE FROM user_accounts WHERE id = $1 RETURNING id", [id]);
      if (gone.rows.length === 0) throw userNotFound();
      await writeAudit(tx, audit(actor, "user.delete", id));
    }, { retry: true });
  } catch (e) {
    if (sqlState(e) === "23503") throw conflict("USER_IN_USE", "User masih dirujuk oleh data lain.");
    throw e;
  }
}
