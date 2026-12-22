import { TARGET_SEED } from "../../contract/seed/target";

/** A session cookie for a seeded account, without going through sign-in: a `user_sessions` row and a signed token. */
export async function sessionCookie(accountId: number): Promise<string> {
  const { query } = await import("@/server/db");
  const { ACCESS_COOKIE, signAccessToken } = await import("@/server/auth/token");
  const a = (
    await query<{ role: keyof typeof TARGET_SEED.accounts; voter_id: number | null }>(
      "SELECT role::text AS role, voter_id FROM user_accounts WHERE id = $1",
      [accountId],
    )
  ).rows[0];
  const sid = (
    await query<{ id: number }>(
      "INSERT INTO user_sessions (user_id, refresh_token_hash, expires_at) VALUES ($1, md5(random()::text), now() + interval '1 day') RETURNING id",
      [accountId],
    )
  ).rows[0].id;
  return `${ACCESS_COOKIE}=${await signAccessToken({ id: accountId, role: a.role, voterId: a.voter_id ?? undefined }, sid)}`;
}
