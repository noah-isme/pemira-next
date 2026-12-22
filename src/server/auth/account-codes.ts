import "server-only";
import { createHmac, randomBytes } from "node:crypto";
import { getServerEnv } from "@/env/server";
import { CODE_ALPHABET, CODE_LENGTH, normaliseCode } from "@/utils/accountCode";
import { writeAudit } from "../audit";
import { now } from "../clock";
import { query, withTx, type Tx } from "../db";
import { badRequest, conflict, notFound } from "../http/errors";
import { lockAccounts, lockSessionsOfAccounts } from "../locks";
import { hashPassword } from "./password";
import { findAccountByUsername } from "./session";
import { normaliseIdentifier, requireAttempt, requireHashSlot } from "./throttle";

/**
 * Activation and reset codes on `account_tokens` (plan "Activation and reset codes").
 *
 * - Stored as `<key id>:<HMAC-SHA-256 of the code under ACCOUNT_CODE_PEPPER, hex>`, never in clear. The pepper is
 *   not in the database, so a dump cannot be searched for codes.
 * - Pepper rotation: the old pepper and id move to ACCOUNT_CODE_PEPPER_PREVIOUS and _PREVIOUS_ID, the new ones take
 *   their place. Codes of both verify, new codes use the current one. The previous pair can go after 7 days, when
 *   no code issued under it is live.
 * - The account's state decides the purpose: ACTIVATE while it has no password, RESET afterwards. A code of the
 *   other purpose does nothing.
 * - Issuing and using take the account's row lock first, so for one account they run one after another.
 */
export type CodePurpose = "ACTIVATE" | "RESET";

const MINUTE_MS = 60_000;
export const CODE_TTL_MS: Record<CodePurpose, number> = { ACTIVATE: 7 * 24 * 60 * MINUTE_MS, RESET: 15 * MINUTE_MS };

/** The purpose a code must have for account `a`. An empty hash is no password (as at sign-in). */
const PURPOSE_SQL = "CASE WHEN coalesce(a.password_hash, '') = '' THEN 'ACTIVATE' ELSE 'RESET' END";

function generateCode(): string {
  // 32 symbols: the low five bits of a random byte pick one without bias.
  return Array.from(randomBytes(CODE_LENGTH), (b) => CODE_ALPHABET[b & 31]).join("");
}

const digestOf = (code: string, keyId: string, pepper: string) => `${keyId}:${createHmac("sha256", pepper).update(code).digest("hex")}`;

function currentDigest(code: string): string {
  const env = getServerEnv();
  return digestOf(code, env.ACCOUNT_CODE_PEPPER_ID, env.ACCOUNT_CODE_PEPPER);
}

/** The digests a presented code may be stored under: the current pepper's, and the previous one's in a rotation. */
function acceptedDigests(code: string): string[] {
  const { ACCOUNT_CODE_PEPPER_PREVIOUS: pepper, ACCOUNT_CODE_PEPPER_PREVIOUS_ID: id } = getServerEnv();
  return pepper && id ? [currentDigest(code), digestOf(code, id, pepper)] : [currentDigest(code)];
}

// ------------------------------------------------------------------------------------------ issuing

export type IssuedCode = {
  accountId: number;
  voterId: number | null;
  identifier: string;
  name: string;
  purpose: CodePurpose;
  /** 12 characters, ungrouped. This is the only time it exists outside the voter's hands. */
  code: string;
  expiresAt: Date;
};

export type IssueInput = {
  accountIds: readonly number[];
  /** Only accounts whose state calls for one of these purposes get a code. */
  purposes: readonly CodePurpose[];
  /** What happens to an account that has a live code: `keep` skips it (bulk), `replace` revokes that code. */
  live: "keep" | "replace";
  /** Set for a bulk issuance, so the batch can be listed and revoked. */
  batchId: string | null;
  /**
   * The election a batch is issued for: kept in the audit row, by which its batches are listed. Only voters' own
   * accounts get a code then; the role is read under the account lock, so a promotion at the same moment counts.
   */
  electionId?: number;
  actor: { accountId: number; requestId: string };
};

/** Revokes every live code, of either purpose, of accounts the caller has locked. Returns how many. */
export async function revokeLiveCodes(tx: Tx, accountIds: readonly number[]): Promise<number> {
  const r = await tx.query(
    `UPDATE public.account_tokens SET revoked_at = $2
      WHERE account_id = ANY($1::bigint[]) AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $2`,
    [accountIds, now()],
  );
  return r.rowCount ?? 0;
}

/**
 * Issue one code per eligible account, in the caller's transaction, with one audit row for the call. Accounts that
 * are inactive, need another purpose or (with `keep`) have a live code are left out of the result. The caller
 * answers with the codes only after the transaction has committed.
 */
export async function issueAccountCodes(tx: Tx, input: IssueInput): Promise<IssuedCode[]> {
  await lockAccounts(tx, input.accountIds);
  const at = now();
  const { rows } = await tx.query<{ id: number; voter_id: number | null; username: string; full_name: string; purpose: CodePurpose }>(
    `SELECT * FROM (
       -- The voter's name as the roll has it: an import corrects it there and not on the account.
       SELECT a.id, a.voter_id, a.username, coalesce(v.name, a.full_name) AS full_name, ${PURPOSE_SQL} AS purpose
         FROM public.user_accounts a LEFT JOIN public.voters v ON v.id = a.voter_id
        WHERE a.id = ANY($1::bigint[]) AND a.is_active AND ($5 OR a.role IN ('STUDENT', 'LECTURER', 'STAFF'))
     ) c
      WHERE c.purpose = ANY($2::text[])
        AND ($3 OR NOT EXISTS (
              SELECT 1 FROM public.account_tokens t
               WHERE t.account_id = c.id AND t.purpose = c.purpose AND t.used_at IS NULL AND t.revoked_at IS NULL AND t.expires_at > $4))
      ORDER BY c.id`,
    [input.accountIds, input.purposes, input.live === "replace", at, input.electionId === undefined],
  );
  if (rows.length === 0) return [];

  const ids = rows.map((r) => r.id);
  let replaced = 0;
  if (input.live === "replace") {
    replaced = await revokeLiveCodes(tx, ids);
  }
  const issued = rows.map((r): IssuedCode => ({
    accountId: r.id,
    voterId: r.voter_id,
    identifier: r.username,
    name: r.full_name,
    purpose: r.purpose,
    code: generateCode(),
    expiresAt: new Date(at.getTime() + CODE_TTL_MS[r.purpose]),
  }));
  await tx.query(
    `INSERT INTO public.account_tokens (account_id, purpose, code_digest, expires_at, batch_id, issued_by_account_id, created_at)
     SELECT c.account_id, c.purpose, c.code_digest, c.expires_at, $5, $6, $7
       FROM unnest($1::bigint[], $2::text[], $3::text[], $4::timestamptz[]) AS c (account_id, purpose, code_digest, expires_at)`,
    [ids, issued.map((c) => c.purpose), issued.map((c) => currentDigest(c.code)), issued.map((c) => c.expiresAt), input.batchId, input.actor.accountId, at],
  );
  await writeAudit(tx, {
    actorAccountId: input.actor.accountId,
    action: "account.code.issue",
    requestId: input.actor.requestId,
    entityType: input.batchId !== null ? "account_code_batch" : "account",
    entityId: input.batchId ?? ids.join(","),
    metadata: { ...(input.electionId !== undefined ? { election_id: input.electionId } : {}), count: issued.length, purposes: [...new Set(issued.map((c) => c.purpose))], replaced },
  });
  return issued;
}

/**
 * One code for one voter, for the admin who hands it over: ACTIVATE or RESET by the account's state
 * (docs/tps-flow.md, section 7). It replaces a code the voter still has, which may be lost.
 */
export async function issueVoterCode(voterId: number, actor: IssueInput["actor"]): Promise<IssuedCode> {
  return withTx(async (tx) => {
    const voter = (
      await tx.query<{ account_id: number | null }>(
        "SELECT a.id AS account_id FROM public.voters v LEFT JOIN public.user_accounts a ON a.voter_id = v.id WHERE v.id = $1",
        [voterId],
      )
    ).rows[0];
    if (!voter) throw notFound("VOTER_NOT_FOUND", "Pemilih tidak ditemukan.");
    if (voter.account_id === null) throw conflict("ACCOUNT_MISSING", "Pemilih ini belum memiliki akun.");
    const [issued] = await issueAccountCodes(tx, { accountIds: [voter.account_id], purposes: ["ACTIVATE", "RESET"], live: "replace", batchId: null, actor });
    if (!issued) throw conflict("ACCOUNT_INACTIVE", "Akun pemilih ini tidak aktif.");
    return issued;
  });
}

// ------------------------------------------------------------------------------------------ using a code

/** One answer for every reason, so it does not say whether a code exists. */
export const invalidCode = () => badRequest("INVALID_CODE", "Kode salah, sudah dipakai, atau sudah kedaluwarsa. Minta kode baru kepada panitia.");

export type SetPasswordInput = { identifier: string; code: string; password: string; ip: string; requestId: string };

/**
 * Set the password of the account a live code belongs to. Order: throttle counters; account; HMAC and lookup of the
 * code; global hashing cap; one scrypt hash, outside any transaction. Then one transaction under the account's lock
 * uses the code (only if it is still live and of the right purpose), stores the hash, marks the account activated and
 * revokes its sessions and its other codes.
 *
 * One throttle action covers both purposes: the purpose is not known before the counters are taken, and separate
 * counters would double the guesses.
 */
export async function setPasswordWithCode(input: SetPasswordInput): Promise<void> {
  await requireAttempt("reset", input.identifier, input.ip);
  const code = normaliseCode(input.code);
  if (!code) throw invalidCode();
  const account = await findAccountByUsername(input.identifier.trim(), normaliseIdentifier(input.identifier));
  if (!account?.is_active) throw invalidCode();
  const token = (
    await query<{ id: number }>(
      `SELECT t.id FROM public.account_tokens t JOIN public.user_accounts a ON a.id = t.account_id
        WHERE t.account_id = $1 AND t.code_digest = ANY($2::text[]) AND t.purpose = ${PURPOSE_SQL}
          AND t.used_at IS NULL AND t.revoked_at IS NULL AND t.expires_at > $3`,
      [account.id, acceptedDigests(code), now()],
    )
  ).rows[0];
  if (!token) throw invalidCode();
  await requireHashSlot();
  const hash = await hashPassword(input.password);

  await withTx(async (tx) => {
    await lockAccounts(tx, [account.id]);
    const at = now();
    const used = await tx.query<{ purpose: CodePurpose }>(
      `UPDATE public.account_tokens t SET used_at = $2 FROM public.user_accounts a
        WHERE t.id = $1 AND a.id = t.account_id AND a.is_active AND t.purpose = ${PURPOSE_SQL}
          AND t.used_at IS NULL AND t.revoked_at IS NULL AND t.expires_at > $2
        RETURNING t.purpose`,
      [token.id, at],
    );
    if (used.rows.length === 0) throw invalidCode();
    await tx.query("UPDATE public.user_accounts SET password_hash = $2, activated_at = coalesce(activated_at, $3), updated_at = $3 WHERE id = $1", [
      account.id,
      hash,
      at,
    ]);
    const sessions = await lockSessionsOfAccounts(tx, [account.id], { unrevokedOnly: true });
    await tx.query("UPDATE public.user_sessions SET revoked_at = $2 WHERE id = ANY($1::bigint[])", [sessions, at]);
    await tx.query("UPDATE public.account_tokens SET revoked_at = $2 WHERE account_id = $1 AND used_at IS NULL AND revoked_at IS NULL", [account.id, at]);
    await writeAudit(tx, {
      actorAccountId: account.id,
      action: "account.code.use",
      entityType: "account",
      entityId: account.id,
      requestId: input.requestId,
      metadata: { purpose: used.rows[0].purpose, code_id: token.id, sessions_revoked: sessions.length },
    });
  });
}
