import "server-only";
import { randomUUID } from "node:crypto";
import type { Actor } from "../adminuser";
import { writeAudit } from "../audit";
import { issueAccountCodes, type IssuedCode } from "../auth/account-codes";
import { now } from "../clock";
import { isQueryTimeout, query, withTx, type Tx } from "../db";
import { conflict, notFound, serviceUnavailable } from "../http/errors";
import { lockAccounts } from "../locks";
import { activationSql, binder, FROM, liveActivation, rollWhere, type RollFilter } from "./queries";

/**
 * Activation codes in bulk (plan step 29). A batch is every code of one issuance; it leaves the server once, in the
 * answer of the request that issued it, after the commit. What remains are the digests in `account_tokens` and the
 * audit row, which names the election, the admin and the count: the list of batches is read from those rows, so an
 * audit row of an issuance must be kept as long as its codes can be live (7 days).
 *
 * An account belongs to a person, not to an election: a voter on two rolls who holds a live code of one election is
 * skipped by the other, and revoking by filter reaches that code too.
 */
const electionNotFound = () => notFound("ELECTION_NOT_FOUND", "Pemilu tidak ditemukan.");

async function assertElection(tx: Tx, electionId: number): Promise<void> {
  if ((await tx.query("SELECT 1 FROM elections WHERE id = $1", [electionId])).rows.length === 0) throw electionNotFound();
}

/** A wait beyond the query timeout inside the transaction: nothing was committed. */
async function orBusy<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (!isQueryTimeout(e)) throw e;
    throw serviceUnavailable(10, "CODES_BUSY", "Akun pemilih sedang dipakai proses lain. Tidak ada yang diubah; coba lagi sebentar lagi.");
  }
}

/** An SQL condition: the batch id is that of an issuance for another election than `$election`. */
const ofAnotherElection = (election: string) => `coalesce(t.batch_id::text IN (
    SELECT l.entity_id FROM admin_audit_log l
     WHERE l.entity_type = 'account_code_batch' AND l.action = 'account.code.issue' AND l.metadata->>'election_id' <> ${election}), false)`;

type SkipReason = "live_code" | "activated" | "inactive" | "no_account";
type Candidate = { voter_id: number; account_id: number | null; state: SkipReason | "eligible" };

/** The voters of the filter, and whether each can get a code. A blacklisted voter or a deactivated account cannot. */
async function readCandidates(tx: Tx, electionId: number, filter: RollFilter, voterIds: number[] | null = null): Promise<Candidate[]> {
  const { params, bind } = binder();
  const status = activationSql(bind(now()));
  const where = rollWhere(electionId, filter, bind) + (voterIds ? ` AND ev.voter_id = ANY(${bind(voterIds)}::bigint[])` : "");
  return (
    await tx.query<Candidate>(
      `SELECT voter_id, account_id, CASE WHEN activation = 'NO_ACCOUNT' THEN 'no_account' WHEN activation = 'ACTIVE' THEN 'activated'
                WHEN NOT usable THEN 'inactive' WHEN activation = 'CODE_ISSUED' THEN 'live_code' ELSE 'eligible' END AS state
         FROM (SELECT ev.voter_id, ua.id AS account_id, ua.is_active AND vs.is_eligible AS usable, ${status} AS activation ${FROM} WHERE ${where}) c
        ORDER BY account_id`,
      params,
    )
  ).rows;
}

type Skipped = Record<SkipReason, number>;
function countSkipped(voters: Candidate[]): Skipped {
  const skipped = { live_code: 0, activated: 0, inactive: 0, no_account: 0 };
  for (const v of voters) if (v.state !== "eligible") skipped[v.state]++;
  return skipped;
}

/** How many voters `issueActivationCodes` would give a code now. Reads only. */
export async function countActivationCodes(electionId: number, filter: RollFilter): Promise<{ count: number; skipped: Skipped }> {
  return withTx(
    async (tx) => {
      await assertElection(tx, electionId);
      const voters = await readCandidates(tx, electionId, filter);
      return { count: voters.filter((v) => v.state === "eligible").length, skipped: countSkipped(voters) };
    },
    { readOnly: true },
  );
}

/** `otherElections`: how many of the skipped `live_code` voters hold a code of another election's batch. */
export type IssuedBatch = { batchId: string | null; codes: IssuedCode[]; skipped: Skipped; otherElections: number };

/** One code for each unactivated voter of the filter without a live one. Without any such voter there is no batch. */
export async function issueActivationCodes(electionId: number, filter: RollFilter, actor: Actor): Promise<IssuedBatch> {
  return withTx(
    (tx) =>
      orBusy(async () => {
        await assertElection(tx, electionId);
        const voters = await readCandidates(tx, electionId, filter);
        const eligible = voters.filter((v) => v.state === "eligible");
        const batchId = randomUUID();
        const codes =
          eligible.length === 0
            ? []
            : await issueAccountCodes(tx, { accountIds: eligible.map((v) => v.account_id!), purposes: ["ACTIVATE"], live: "keep", batchId, electionId, actor });
        // Voters whom another request activated, gave a code or blocked before this one held their account.
        const issued = new Set(codes.map((c) => c.accountId));
        const missed = eligible.filter((v) => !issued.has(v.account_id!)).map((v) => v.voter_id);
        const skippedVoters = [...voters.filter((v) => v.state !== "eligible"), ...(missed.length > 0 ? await readCandidates(tx, electionId, filter, missed) : [])];
        const holders = skippedVoters.filter((v) => v.state === "live_code").map((v) => v.account_id!);
        const elsewhere =
          holders.length === 0
            ? 0
            : (
                await tx.query<{ n: number }>(
                  `SELECT count(DISTINCT t.account_id) AS n FROM account_tokens t WHERE t.account_id = ANY($1::bigint[]) AND ${liveActivation("$2")} AND ${ofAnotherElection("$3")}`,
                  [holders, now(), String(electionId)],
                )
              ).rows[0].n;
        return { batchId: codes.length > 0 ? batchId : null, codes, skipped: countSkipped(skippedVoters), otherElections: elsewhere };
      }),
    { retry: true },
  );
}

export type RevokeTarget = { batchId: string } | { filter: RollFilter };
type LiveCode = { id: number; account_id: number; batch_id: string | null; other_election: boolean };

async function readLiveCodes(tx: Tx, electionId: number, target: RevokeTarget): Promise<LiveCode[]> {
  const { params, bind } = binder();
  const at = bind(now());
  const columns = `t.id, t.account_id, t.batch_id::text AS batch_id, ${ofAnotherElection(bind(String(electionId)))} AS other_election`;
  if ("batchId" in target) {
    const issued = await tx.query(
      `SELECT 1 FROM admin_audit_log WHERE entity_type = 'account_code_batch' AND entity_id = $1 AND action = 'account.code.issue' AND metadata->>'election_id' = $2`,
      [target.batchId, String(electionId)],
    );
    if (issued.rows.length === 0) throw notFound("BATCH_NOT_FOUND", "Batch kode tidak ditemukan pada pemilu ini.");
    return (await tx.query<LiveCode>(`SELECT ${columns} FROM account_tokens t WHERE t.batch_id = ${bind(target.batchId)}::uuid AND ${liveActivation(at)}`, params)).rows;
  }
  const where = rollWhere(electionId, target.filter, bind);
  return (await tx.query<LiveCode>(`SELECT ${columns} ${FROM} JOIN account_tokens t ON t.account_id = ua.id WHERE ${where} AND ${liveActivation(at)}`, params)).rows;
}

/**
 * Without `confirmed`: how many live activation codes would be revoked, and nothing else. With it: revokes them, if
 * there are still exactly that many. `other_elections`: how many of them were issued for another election.
 */
export async function revokeActivationCodes(electionId: number, target: RevokeTarget, confirmed: number | null, actor: Actor): Promise<{ count: number; other_elections: number; revoked: boolean }> {
  return withTx(
    (tx) =>
      orBusy(async () => {
        await assertElection(tx, electionId);
        const found = await readLiveCodes(tx, electionId, target);
        const others = (codes: LiveCode[]) => codes.filter((t) => t.other_election).length;
        if (confirmed === null) return { count: found.length, other_elections: others(found), revoked: false };
        // The account locks keep these codes as they are: using or replacing one takes the same lock first.
        await lockAccounts(tx, [...new Set(found.map((t) => t.account_id))]);
        const at = now();
        const still = new Set(
          (await tx.query<{ id: number }>(`SELECT t.id FROM account_tokens t WHERE t.id = ANY($1::bigint[]) AND ${liveActivation("$2")}`, [found.map((t) => t.id), at])).rows.map((t) => t.id),
        );
        const live = found.filter((t) => still.has(t.id));
        if (live.length !== confirmed) {
          throw conflict("COUNT_CHANGED", `Jumlah kode yang masih berlaku sekarang ${live.length}. Tidak ada yang dicabut; periksa lalu konfirmasi lagi.`, { count: live.length });
        }
        if (live.length === 0) return { count: 0, other_elections: 0, revoked: false };
        await tx.query("UPDATE account_tokens SET revoked_at = $2 WHERE id = ANY($1::bigint[])", [live.map((t) => t.id), at]);
        await writeAudit(tx, {
          actorAccountId: actor.accountId,
          requestId: actor.requestId,
          action: "account.code.revoke",
          entityType: "batchId" in target ? "account_code_batch" : "election",
          entityId: "batchId" in target ? target.batchId : electionId,
          metadata: { election_id: electionId, count: live.length, other_elections: others(live), batch_ids: [...new Set(live.flatMap((t) => t.batch_id ?? []))] },
        });
        return { count: live.length, other_elections: others(live), revoked: true };
      }),
    { retry: true },
  );
}

export type BatchRow = {
  batch_id: string;
  issued_at: Date;
  issued_by: string | null;
  count: number;
  live: number;
  used: number;
};

/** The issuances of an election, latest first, with how many of their codes still work. Never a code. */
export async function listBatches(electionId: number): Promise<BatchRow[]> {
  if ((await query("SELECT 1 FROM elections WHERE id = $1", [electionId])).rows.length === 0) throw electionNotFound();
  return (
    await query<BatchRow>(
      `SELECT l.entity_id AS batch_id, l.created_at AS issued_at, a.username AS issued_by, (l.metadata->>'count')::int AS count, c.live, c.used
         FROM admin_audit_log l LEFT JOIN user_accounts a ON a.id = l.actor_account_id
        CROSS JOIN LATERAL (SELECT count(*) FILTER (WHERE ${liveActivation("$2")}) AS live, count(*) FILTER (WHERE t.used_at IS NOT NULL) AS used
                              FROM account_tokens t WHERE t.batch_id = l.entity_id::uuid) c
        WHERE l.entity_type = 'account_code_batch' AND l.action = 'account.code.issue' AND l.metadata->>'election_id' = $1
        ORDER BY l.id DESC`,
      [String(electionId), now()],
    )
  ).rows;
}
