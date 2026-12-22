import "server-only";
import { APPROVED_LIFETIME_MS, PENDING_LIFETIME_MS } from "@/config/tps";
import { writeAudit } from "../audit";
import { sessionRevoked } from "../auth/require-auth";
import { now } from "../clock";
import { query, sqlState, withTx, type Tx } from "../db";
import { getCurrentElection } from "../election/public";
import { ApiError, badRequest, conflict, notFound } from "../http/errors";
import { lockCheckins, lockElectionKeyShare, lockOpenCheckins, lockVoterStatus, type LockedElection, type LockedVoterStatus } from "../locks";
import { votingHasEnded, votingIsOpen } from "../voting/window";
import { tpsNotFound, type Actor } from "./admin";

/**
 * Station check-ins: the state machine of docs/tps-flow.md section 2 (T1 to T8 and T12). The casts end a check-in in
 * src/server/voting, blacklist and delete in src/server/roll, the close in src/server/election.
 *
 * Locks, per the lock table: election FOR KEY SHARE, the voter's `voter_status` FOR UPDATE, the check-in rows FOR
 * UPDATE. Every decision is made under them, at an instant read after they are held. Each change writes one audit
 * row about the voter. Nothing here reads `votes` or `candidates`.
 */
export type CheckinState = "PENDING" | "APPROVED" | "REJECTED" | "EXPIRED" | "CANCELLED" | "USED";
export type CheckinSource = "VOTER_SCAN" | "OPERATOR_SCAN" | "OPERATOR_MANUAL";

export const checkinNotFound = () => notFound("CHECKIN_NOT_FOUND", "Check-in tidak ditemukan.");
export const votingClosed = () => conflict("VOTING_CLOSED", "Pemungutan suara sudah ditutup.");
export const votingNotOpen = () => conflict("VOTING_NOT_OPEN", "Pemungutan suara belum dibuka.");
export const tpsNotEnabled = () => conflict("TPS_NOT_ENABLED", "Pemilu ini tidak menyediakan pemungutan suara di TPS.");
const tpsInactive = () => conflict("TPS_INACTIVE", "TPS tidak aktif.");
export const checkinExpired = () => conflict("CHECKIN_EXPIRED", "Check-in sudah kedaluwarsa. Silakan check-in ulang.");

/** 403 when the voter is off the roll or blacklisted. */
export function assertEligible(vs: LockedVoterStatus | undefined): asserts vs is LockedVoterStatus {
  if (!vs) throw new ApiError(403, "NOT_ELIGIBLE", "Tidak terdaftar sebagai pemilih pada pemilu ini.", { reason: "NOT_ON_ROLL" });
  if (!vs.is_eligible) throw new ApiError(403, "NOT_ELIGIBLE", "Pemilih diblokir dan tidak dapat memilih.", { reason: "BLACKLISTED" });
}

// ------------------------------------------------------------------------------------------------ reading

/**
 * The state every read shows (section 2.2), in SQL: a PENDING or APPROVED row past its lifetime, or of an election
 * whose voting has ended (as `votingHasEnded`), is EXPIRED although nobody has stored that yet. `c`, `e` are the
 * aliases of `tps_checkins` and `elections`, `at` the parameter holding `now()`.
 */
export const effectiveStatus = (c: string, e: string, at: string) =>
  `CASE WHEN ${c}.status IN ('PENDING', 'APPROVED') AND (${c}.expires_at <= ${at}::timestamptz OR ${e}.status IN ('VOTING_CLOSED', 'CLOSED', 'RECAP', 'ARCHIVED')
          OR ${e}.admin_closed_at IS NOT NULL OR ${e}.sealed_at IS NOT NULL OR coalesce(${e}.voting_end_at <= ${at}::timestamptz, false))
        THEN 'EXPIRED' ELSE ${c}.status::text END`;

/** What an operator sees of a check-in. Voter fields are identity only; no candidate. `ended_at` of a USED row is exactly the time of the vote. */
export type CheckinItem = {
  id: number;
  status: CheckinState;
  source: CheckinSource;
  voter: { id: number; nim: string; name: string; faculty: string | null; study_program: string | null; cohort_year: number | null };
  created_at: Date;
  expires_at: Date;
  approved_at: Date | null;
  ended_at: Date | null;
  rejection_reason: string | null;
  approved_by_name: string | null;
};

export type CheckinItemRow = Omit<CheckinItem, "voter"> & {
  voter_id: number;
  nim: string;
  name: string;
  faculty_name: string | null;
  study_program_name: string | null;
  cohort_year: number | null;
};

/** Columns of `CheckinItemRow`; needs the joins of `ITEM_JOINS`. */
export const itemColumns = (at: string) => `c.id, ${effectiveStatus("c", "e", at)} AS status, c.source, c.voter_id, v.nim, v.name, v.faculty_name, v.study_program_name,
  v.cohort_year, c.created_at, c.expires_at, c.approved_at, c.ended_at, c.rejection_reason, op.full_name AS approved_by_name`;
export const ITEM_JOINS = `tps_checkins c JOIN elections e ON e.id = c.election_id JOIN voters v ON v.id = c.voter_id
  LEFT JOIN user_accounts op ON op.id = c.approved_by_id`;

export const toCheckinItem = (r: CheckinItemRow): CheckinItem => ({
  id: r.id,
  status: r.status,
  source: r.source,
  voter: { id: r.voter_id, nim: r.nim, name: r.name, faculty: r.faculty_name, study_program: r.study_program_name, cohort_year: r.cohort_year },
  created_at: r.created_at,
  expires_at: r.expires_at,
  approved_at: r.approved_at,
  ended_at: r.ended_at,
  rejection_reason: r.rejection_reason,
  approved_by_name: r.approved_by_name,
});

/** What the voter sees of their own check-in. */
export type VoterCheckin = {
  id: number;
  status: CheckinState;
  source: CheckinSource;
  tps: { id: number; code: string; name: string };
  created_at: Date;
  expires_at: Date;
  approved_at: Date | null;
  ended_at: Date | null;
  rejection_reason: string | null;
};

const itemInTx = async (tx: Tx, id: number, at: Date): Promise<CheckinItem> =>
  toCheckinItem((await tx.query<CheckinItemRow>(`SELECT ${itemColumns("$2")} FROM ${ITEM_JOINS} WHERE c.id = $1`, [id, at])).rows[0]);

async function voterCheckinInTx(tx: Tx, id: number, at: Date): Promise<VoterCheckin> {
  const { tps_id, tps_code, tps_name, ...c } = (
    await tx.query<Omit<VoterCheckin, "tps"> & { tps_id: number; tps_code: string; tps_name: string }>(
      `SELECT c.id, ${effectiveStatus("c", "e", "$2")} AS status, c.source, c.created_at, c.expires_at, c.approved_at, c.ended_at, c.rejection_reason,
              t.id AS tps_id, t.code AS tps_code, t.name AS tps_name
         FROM tps_checkins c JOIN elections e ON e.id = c.election_id JOIN tps t ON t.id = c.tps_id WHERE c.id = $1`,
      [id, at],
    )
  ).rows[0];
  return { ...c, tps: { id: tps_id, code: tps_code, name: tps_name } };
}

// ------------------------------------------------------------------------------------------------ writing

const audit = (tx: Tx, actor: Actor, action: string, voterId: number, metadata: Record<string, unknown>) =>
  writeAudit(tx, { actorAccountId: actor.accountId, requestId: actor.requestId, action: `tps.checkin.${action}`, entityType: "voter", entityId: voterId, metadata });

const approvedUntil = (e: LockedElection, at: Date) => new Date(Math.min(at.getTime() + APPROVED_LIFETIME_MS, e.voting_end_at?.getTime() ?? Infinity));

/** The voter-side copy the roll list shows, written with the approval. */
const recordArrival = (tx: Tx, electionId: number, voterId: number, at: Date) =>
  tx.query("UPDATE election_voters SET checked_in_at = $3 WHERE election_id = $1 AND voter_id = $2", [electionId, voterId, at]);

async function storeApproval(tx: Tx, e: LockedElection, c: { id: number; voterId: number }, operatorId: number, at: Date): Promise<void> {
  await tx.query("UPDATE tps_checkins SET status = 'APPROVED', approved_at = $2, approved_by_id = $3, expires_at = $4 WHERE id = $1", [c.id, at, operatorId, approvedUntil(e, at)]);
  await recordArrival(tx, e.id, c.voterId, at);
}

type OpenCheckin = Awaited<ReturnType<typeof lockOpenCheckins>>[number];

/**
 * T12: locks the voter's open check-ins, stores those past their lifetime as EXPIRED, so that they cannot block the
 * one-open index, and returns the one that is really open. The caller holds the voter's `voter_status` lock.
 */
export async function expireStaleCheckins(tx: Tx, electionId: number, voterId: number, at: Date): Promise<OpenCheckin | null> {
  const rows = await lockOpenCheckins(tx, electionId, voterId);
  const stale = rows.filter((c) => c.expires_at <= at).map((c) => c.id);
  if (stale.length > 0) await tx.query("UPDATE tps_checkins SET status = 'EXPIRED', ended_at = $2 WHERE id = ANY($1::bigint[])", [stale, at]);
  return rows.find((c) => c.expires_at > at) ?? null;
}

type Creation = { electionId: number; tpsId: number; voterId: number; actor: Actor } & (
  | { source: "VOTER_SCAN"; qrId: number }
  | { source: "OPERATOR_SCAN" | "OPERATOR_MANUAL" }
);

/** T1, T2 and T3. An open check-in at the same station is returned, not repeated. */
async function createInTx(tx: Tx, c: Creation, currentElectionId: number): Promise<{ id: number; created: boolean; at: Date }> {
  const election = await lockElectionKeyShare(tx, c.electionId);
  if (!election) throw tpsNotFound();
  const vs = (await lockVoterStatus(tx, c.electionId, [c.voterId]))[0];
  const at = now();
  const byVoter = c.source === "VOTER_SCAN";
  const station = (
    await tx.query<{ status: string; qr_active: boolean | null }>(
      "SELECT t.status::text AS status, (SELECT is_active FROM tps_qr WHERE id = $3 AND tps_id = t.id) AS qr_active FROM tps t WHERE t.id = $1 AND t.election_id = $2",
      [c.tpsId, c.electionId, byVoter ? c.qrId : null],
    )
  ).rows[0];
  if (!station) throw tpsNotFound();
  if (byVoter && !station.qr_active) throw badRequest("QR_REVOKED", "QR sudah tidak berlaku."); // rotated since it was resolved
  assertEligible(vs);
  // The operator learns that the voter voted, not when or how.
  if (vs.has_voted) throw conflict("ALREADY_VOTED", "Pemilih sudah memberikan suara.", byVoter ? { method: vs.voting_method, voted_at: vs.voted_at } : undefined);
  if (votingHasEnded(election, at)) throw votingClosed();
  // The voter's status and cast follow the current election, so a check-in in any other could never be used.
  if (!votingIsOpen(election, at) || c.electionId !== currentElectionId) throw votingNotOpen();
  if (!election.tps_enabled) throw tpsNotEnabled();
  if (station.status !== "ACTIVE") throw tpsInactive();

  const open = await expireStaleCheckins(tx, c.electionId, c.voterId, at);
  if (open && open.tps_id !== c.tpsId) {
    const tps = (await tx.query("SELECT id, code, name FROM tps WHERE id = $1", [open.tps_id])).rows[0];
    throw conflict("CHECKIN_EXISTS", "Pemilih masih memiliki check-in di TPS lain.", { tps, status: open.status });
  }
  const where = { election_id: c.electionId, tps_id: c.tpsId };
  if (open) {
    if (!byVoter && open.status === "PENDING") {
      await storeApproval(tx, election, { id: open.id, voterId: c.voterId }, c.actor.accountId, at);
      await audit(tx, c.actor, "approve", c.voterId, { ...where, checkin_id: open.id, by: c.source });
    }
    return { id: open.id, created: false, at };
  }
  const { id } = (
    await tx.query<{ id: number }>(
      `INSERT INTO tps_checkins (election_id, tps_id, voter_id, qr_id, status, source, scan_at, created_at, expires_at, approved_at, approved_by_id)
       VALUES ($1, $2, $3, $4, $5::tps_checkin_status, $6, $7, $7, $8, $9, $10) RETURNING id`,
      byVoter
        ? [c.electionId, c.tpsId, c.voterId, c.qrId, "PENDING", c.source, at, new Date(at.getTime() + PENDING_LIFETIME_MS), null, null]
        : [c.electionId, c.tpsId, c.voterId, null, "APPROVED", c.source, at, approvedUntil(election, at), at, c.actor.accountId],
    )
  ).rows[0];
  if (!byVoter) await recordArrival(tx, c.electionId, c.voterId, at);
  await audit(tx, c.actor, "create", c.voterId, { ...where, checkin_id: id, source: c.source, status: byVoter ? "PENDING" : "APPROVED" });
  return { id, created: true, at };
}

/** One transaction with the plan's one retry. An account deleted since it was authenticated is a session that ended. */
async function write<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  try {
    return await withTx(fn, { retry: true });
  } catch (e) {
    const constraint = (e as { constraint?: string }).constraint ?? "";
    if (sqlState(e) === "23503" && /^(tps_checkins_(approved|rejected)_by_id|admin_audit_log_actor_account_id)_fkey$/.test(constraint)) throw sessionRevoked();
    throw e;
  }
}

/** T1: the voter scanned the station's QR (already resolved). */
export async function checkInByVoter(c: { electionId: number; tpsId: number; qrId: number; voterId: number }, actor: Actor): Promise<{ created: boolean; checkin: VoterCheckin }> {
  const current = await getCurrentElection(); // also opens an election whose start has come
  return write(async (tx) => {
    const r = await createInTx(tx, { ...c, source: "VOTER_SCAN", actor }, current.id);
    return { created: r.created, checkin: await voterCheckinInTx(tx, r.id, r.at) };
  });
}

/** T2 and T3: the operator scanned the voter's QR or typed the NIM. */
export async function checkInByOperator(
  c: { electionId: number; tpsId: number; voterId: number; source: "OPERATOR_SCAN" | "OPERATOR_MANUAL" },
  actor: Actor,
): Promise<{ created: boolean; checkin: CheckinItem }> {
  const current = await getCurrentElection();
  return write(async (tx) => {
    const r = await createInTx(tx, { ...c, actor }, current.id);
    return { created: r.created, checkin: await itemInTx(tx, r.id, r.at) };
  });
}

/** The voter a NIM names on the roll of the station's election (T3). */
export async function voterByNim(electionId: number, tpsId: number, nim: string): Promise<number> {
  if ((await query("SELECT 1 FROM tps WHERE id = $2 AND election_id = $1", [electionId, tpsId])).rows.length === 0) throw tpsNotFound();
  const r = await query<{ voter_id: number }>("SELECT voter_id FROM election_voters WHERE election_id = $1 AND nim = $2", [electionId, nim]);
  if (!r.rows[0]) throw notFound("VOTER_NOT_FOUND", "NIM tidak terdaftar pada pemilu ini.");
  return r.rows[0].voter_id;
}

export type StationCheckin = { id: number; electionId: number; tpsId: number };

type Locked = {
  election: LockedElection;
  vs: LockedVoterStatus;
  voterId: number;
  tpsId: number;
  at: Date;
  /** The effective state and who caused the stored one. */
  state: CheckinState;
  approvedBy: number | null;
  rejectedBy: number | null;
  cancelledBy: string | null;
};

/** Finds the row without a lock, takes the three locks in order, then reads its state again. */
async function lockCheckin(tx: Tx, id: number, mine: (c: { election_id: number; tps_id: number; voter_id: number }) => boolean): Promise<Locked> {
  const found = (await tx.query<{ election_id: number; tps_id: number; voter_id: number }>("SELECT election_id, tps_id, voter_id FROM tps_checkins WHERE id = $1", [id])).rows[0];
  if (!found || !mine(found)) throw checkinNotFound();
  const election = await lockElectionKeyShare(tx, found.election_id);
  const vs = (await lockVoterStatus(tx, found.election_id, [found.voter_id]))[0];
  const row = (await lockCheckins(tx, [id]))[0];
  if (!election || !vs || !row) throw checkinNotFound(); // the voter was taken off the roll meanwhile
  const at = now();
  const s = (
    await tx.query<{ state: CheckinState; approved_by_id: number | null; rejected_by_id: number | null; cancelled_by: string | null }>(
      `SELECT ${effectiveStatus("c", "e", "$2")} AS state, c.approved_by_id, c.rejected_by_id, c.cancelled_by FROM tps_checkins c JOIN elections e ON e.id = c.election_id WHERE c.id = $1`,
      [id, at],
    )
  ).rows[0];
  return { election, vs, voterId: row.voter_id, tpsId: row.tps_id, at, state: s.state, approvedBy: s.approved_by_id, rejectedBy: s.rejected_by_id, cancelledBy: s.cancelled_by };
}

const atStation = (r: StationCheckin) => (c: { election_id: number; tps_id: number }) => c.election_id === r.electionId && c.tps_id === r.tpsId;
const place = (l: Locked, id: number) => ({ election_id: l.election.id, tps_id: l.tpsId, checkin_id: id });

/** Approve and reject act on a PENDING row; the second operator is told what it has become and who did it. */
function assertPending(l: Locked, operatorId: number): void {
  if (l.state === "PENDING") return;
  if (l.state === "EXPIRED") throw votingHasEnded(l.election, l.at) ? votingClosed() : checkinExpired();
  const actedByMe = l.state === "REJECTED" ? l.rejectedBy === operatorId : (l.state === "APPROVED" || l.state === "USED") && l.approvedBy === operatorId;
  throw conflict("CHECKIN_NOT_PENDING", "Check-in sudah diproses.", { current_status: l.state, acted_by_me: actedByMe });
}

/** T4. Refused where a new check-in would be: in an election that is not the current one, or at a station that is not active. */
export async function approveCheckin(ref: StationCheckin, actor: Actor): Promise<CheckinItem> {
  const current = await getCurrentElection();
  return write(async (tx) => {
    const l = await lockCheckin(tx, ref.id, atStation(ref));
    assertPending(l, actor.accountId);
    if (l.vs.has_voted) throw conflict("ALREADY_VOTED", "Pemilih sudah memberikan suara.");
    assertEligible(l.vs);
    if (!votingIsOpen(l.election, l.at) || l.election.id !== current.id) throw votingNotOpen();
    if (!l.election.tps_enabled) throw tpsNotEnabled();
    const station = (await tx.query<{ status: string }>("SELECT status::text AS status FROM tps WHERE id = $1", [l.tpsId])).rows[0];
    if (station.status !== "ACTIVE") throw tpsInactive();
    await storeApproval(tx, l.election, { id: ref.id, voterId: l.voterId }, actor.accountId, l.at);
    await audit(tx, actor, "approve", l.voterId, place(l, ref.id));
    return itemInTx(tx, ref.id, l.at);
  });
}

/** T5. `reason` has 1 to 140 characters. */
export function rejectCheckin(ref: StationCheckin, reason: string, actor: Actor): Promise<CheckinItem> {
  return write(async (tx) => {
    const l = await lockCheckin(tx, ref.id, atStation(ref));
    assertPending(l, actor.accountId);
    await tx.query("UPDATE tps_checkins SET status = 'REJECTED', rejected_by_id = $2, rejection_reason = $3, ended_at = $4 WHERE id = $1", [ref.id, actor.accountId, reason, l.at]);
    await audit(tx, actor, "reject", l.voterId, { ...place(l, ref.id), reason });
    return itemInTx(tx, ref.id, l.at);
  });
}

const storeCancel = (tx: Tx, id: number, by: "VOTER" | "OPERATOR", at: Date) =>
  tx.query("UPDATE tps_checkins SET status = 'CANCELLED', cancelled_by = $2, ended_at = $3 WHERE id = $1", [id, by, at]);

/** T8: withdraws an approval. A PENDING row is rejected instead. */
export function cancelByOperator(ref: StationCheckin, actor: Actor): Promise<CheckinItem> {
  return write(async (tx) => {
    const l = await lockCheckin(tx, ref.id, atStation(ref));
    if (l.state === "EXPIRED") throw checkinExpired();
    const again = l.state === "CANCELLED" && l.cancelledBy === "OPERATOR";
    if (l.state !== "APPROVED" && !again) throw conflict("CHECKIN_NOT_OPEN", "Check-in tidak dapat dibatalkan.", { current_status: l.state });
    if (!again) {
      await storeCancel(tx, ref.id, "OPERATOR", l.at);
      await audit(tx, actor, "cancel", l.voterId, { ...place(l, ref.id), by: "OPERATOR" });
    }
    return itemInTx(tx, ref.id, l.at);
  });
}

/** Whether there is still something to withdraw; an ended check-in, cancelled ones aside, is refused. */
function cancellable(state: CheckinState): boolean {
  if (state === "EXPIRED") throw checkinExpired();
  if (state === "USED" || state === "REJECTED") throw conflict("CHECKIN_NOT_OPEN", "Check-in sudah tidak aktif.", { status: state });
  return state !== "CANCELLED";
}

/**
 * T6 and T7: the voter's own check-in. Repeating it is safe. A check-in that has ended is answered from a plain read: it
 * stays ended, and a voter who repeats the request must not hold up a close or a seal with the election lock.
 */
export function cancelByVoter(id: number, voterId: number, actor: Actor): Promise<VoterCheckin> {
  return write(async (tx) => {
    const at = now();
    const seen = (
      await tx.query<{ voter_id: number; state: CheckinState }>(
        `SELECT c.voter_id, ${effectiveStatus("c", "e", "$2")} AS state FROM tps_checkins c JOIN elections e ON e.id = c.election_id WHERE c.id = $1`,
        [id, at],
      )
    ).rows[0];
    if (seen?.voter_id !== voterId) throw checkinNotFound();
    if (!cancellable(seen.state)) return voterCheckinInTx(tx, id, at);
    const l = await lockCheckin(tx, id, (c) => c.voter_id === voterId);
    if (cancellable(l.state)) {
      await storeCancel(tx, id, "VOTER", l.at);
      await audit(tx, actor, "cancel", voterId, { ...place(l, id), by: "VOTER" });
    }
    return voterCheckinInTx(tx, id, l.at);
  });
}
