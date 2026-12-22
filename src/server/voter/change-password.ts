import "server-only";
import { hashPassword } from "../auth/password";
import { attemptPassword } from "../auth/throttle";
import { query } from "../db";

/**
 * `POST /voters/me/change-password` after input validation. The current password is checked through the sign-in
 * throttle under the account's own username, so guessing here spends the same budget as guessing at sign-in and
 * the same admin unlock clears it. Throws 429/503 from the throttle. Returns false for a wrong current password.
 * The new hash replaces only the hash that was verified, so a concurrent reset is never overwritten.
 */
export async function changePassword(accountId: number, ip: string, currentPassword: string, newPassword: string): Promise<boolean> {
  const username = (await query<{ username: string }>("SELECT username FROM user_accounts WHERE id = $1", [accountId])).rows[0]?.username;
  if (username === undefined) return false;
  const attempt = await attemptPassword({
    action: "signin",
    identifier: username,
    ip,
    password: currentPassword,
    findAccount: async () =>
      (await query<{ password_hash: string | null }>("SELECT password_hash FROM user_accounts WHERE id = $1", [accountId])).rows[0] ?? null,
  });
  if (attempt.outcome !== "ok") return false;
  const r = await query("UPDATE user_accounts SET password_hash = $2 WHERE id = $1 AND password_hash = $3", [
    accountId,
    await hashPassword(newPassword),
    attempt.account.password_hash,
  ]);
  return !!r.rowCount;
}
