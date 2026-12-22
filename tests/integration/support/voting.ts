/** Requests and stored facts shared by the voting suites (plan step 22), on the target seed's open election 1. */
import { randomUUID } from "node:crypto";
import { dispatch } from "./dispatch";

export const ORIGIN = "http://127.0.0.1:3000";
export const key = () => randomUUID();

/** A 1x1 PNG, padded inside a comment chunk to `size` bytes when given. */
export function png(size?: number): Buffer {
  const base = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  return size === undefined ? base : Buffer.concat([base, Buffer.alloc(size - base.length)]);
}
export const pngUrl = (b: Buffer) => `data:image/png;base64,${b.toString("base64")}`;

export type Answer = { status: number; body: Record<string, any>; text: string }; // eslint-disable-line @typescript-eslint/no-explicit-any -- asserted per test

export async function api(cookie: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const res = await dispatch(`http://localhost/api/v1${path}`, {
    method,
    headers: { ...(cookie ? { cookie } : {}), origin: ORIGIN, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {}, text };
}

export const cast = (cookie: string | null, candidateId: number, idempotencyKey: string | null = key(), electionId = 1) =>
  api(cookie, "POST", "/voting/online/cast", { election_id: electionId, candidate_id: candidateId }, idempotencyKey === null ? {} : { "idempotency-key": idempotencyKey });

/** Votes per candidate of one election. */
export async function tally(electionId = 1): Promise<Record<number, number>> {
  const { query } = await import("@/server/db");
  const r = await query<{ candidate_id: number; n: number }>("SELECT candidate_id, count(*)::int AS n FROM votes WHERE election_id = $1 GROUP BY 1 ORDER BY 1", [electionId]);
  return Object.fromEntries(r.rows.map((x) => [x.candidate_id, x.n]));
}

export const total = (t: Record<number, number>) => Object.values(t).reduce((a, b) => a + b, 0);

/** Undoes a seal of election 1 (closing voting seals it), which the triggers refuse to everyone else. */
async function unseal(): Promise<void> {
  const { query, withTx } = await import("@/server/db");
  if ((await query("SELECT 1 FROM elections WHERE id = 1 AND sealed_at IS NOT NULL")).rows.length === 0) return;
  const tables = ["elections", "votes", "published_groups"];
  await withTx(async (tx) => {
    for (const t of tables) await tx.query(`ALTER TABLE ${t} DISABLE TRIGGER USER`);
    await tx.query("DELETE FROM published_groups WHERE election_id = 1");
    await tx.query("UPDATE elections SET sealed_at = NULL WHERE id = 1");
    for (const t of tables) await tx.query(`ALTER TABLE ${t} ENABLE TRIGGER USER`);
  });
}

/** Election 1 as seeded: open, mid-window, nobody has voted or checked in, not sealed. */
export async function resetVotes(): Promise<void> {
  const { query } = await import("@/server/db");
  await unseal();
  await query("DELETE FROM votes WHERE election_id = 1");
  await query("DELETE FROM tps_checkins");
  await query("DELETE FROM voter_tps_qr");
  await query(
    `UPDATE voter_status SET has_voted = false, voting_method = NULL, tps_id = NULL, voted_at = NULL, cast_idempotency_key_hash = NULL,
            digital_signature_path = NULL, is_eligible = true WHERE election_id = 1`,
  );
  await query("UPDATE election_voters SET voted_at = NULL WHERE election_id = 1");
  await query("UPDATE user_accounts SET is_active = true");
  await query(
    `UPDATE elections SET status = 'VOTING_OPEN', admin_closed_at = NULL, online_enabled = true, tps_enabled = true,
            voting_start_at = now() - interval '5 days', voting_end_at = now() + interval '5 days' WHERE id = 1`,
  );
}

/** An open check-in of election 1. */
export async function checkin(voterId: number, status: "PENDING" | "APPROVED", expiresInMinutes = 10): Promise<number> {
  const { query } = await import("@/server/db");
  const r = await query<{ id: number }>(
    `INSERT INTO tps_checkins (election_id, tps_id, voter_id, status, source, expires_at, approved_at)
     VALUES (1, 1, $1, $2::tps_checkin_status, 'OPERATOR_SCAN', now() + make_interval(mins => $3), CASE WHEN $2 = 'APPROVED' THEN now() END) RETURNING id`,
    [voterId, status, expiresInMinutes],
  );
  return r.rows[0].id;
}

/** `n` more enrolled students in election 1 with accounts; returns voter and account ids. */
export async function enrolMany(n: number, electionId = 1): Promise<{ voterId: number; accountId: number }[]> {
  const { withTx } = await import("@/server/db");
  return withTx(async (tx) => {
    const v = await tx.query<{ id: number; nim: string }>(
      `INSERT INTO voters (nim, name, voter_type) SELECT 'S22' || lpad(i::text, 7, '0'), 'Pemilih Uji ' || i, 'STUDENT' FROM generate_series(1, $1::int) i RETURNING id, nim`,
      [n],
    );
    const ids = v.rows.map((r) => r.id);
    await tx.query("INSERT INTO election_voters (election_id, voter_id, nim, status) SELECT $1, id, nim, 'VERIFIED' FROM voters WHERE id = ANY($2::bigint[]) ORDER BY id", [electionId, ids]);
    await tx.query("INSERT INTO voter_status (election_id, voter_id) SELECT $1, unnest($2::bigint[])", [electionId, ids]);
    const a = await tx.query<{ id: number; voter_id: number }>(
      `INSERT INTO user_accounts (username, full_name, role, is_active, voter_id, activated_at)
       SELECT nim, name, 'STUDENT', true, id, now() FROM voters WHERE id = ANY($1::bigint[]) ORDER BY id RETURNING id, voter_id`,
      [ids],
    );
    return a.rows.map((r) => ({ voterId: r.voter_id, accountId: r.id }));
  });
}
