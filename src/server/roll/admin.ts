import "server-only";
import type { Actor } from "../adminuser";
import { writeAudit } from "../audit";
import { votingHasOpened } from "../candidate/admin";
import { now } from "../clock";
import { sqlState, withTx, type Tx } from "../db";
import { enrolVoter, EnrolConflictError, EnrolVotedError, lockAndReadVoters, mergeVoter, setAccountEmail, syncAccounts, writeVoters, type EnrolRow, type VoterFields, type VoterType } from "../enrol";
import { loadUnits } from "../enrol/units";
import { badRequest, conflict, forbidden, notFound, unprocessable } from "../http/errors";
import { lockAccounts, lockElectionKeyShare, lockOpenCheckins, lockRoll, lockSessionsOfAccounts, lockVoterStatus, type LockedElection, type LockedVoterStatus } from "../locks";
import { votingHasEnded } from "../voting/window";
import { jakartaYear, readEnrolment } from "./queries";

/**
 * Writes to the voter roll. Lock order (lock table): the roll advisory lock, the election's FOR KEY SHARE, `voters`,
 * `voter_status`, check-ins, the account, its sessions. Every write leaves an audit row that names the voter.
 */
export type StoredStatus = "PENDING" | "VERIFIED" | "REJECTED";
export type RollStatus = StoredStatus | "VOTED" | "BLOCKED";

const audit = (actor: Actor, action: string, voterId: number, metadata: Record<string, unknown>) => ({
  actorAccountId: actor.accountId,
  requestId: actor.requestId,
  action,
  entityType: "voter",
  entityId: voterId,
  metadata,
});

const electionNotFound = () => notFound("ELECTION_NOT_FOUND", "Pemilu tidak ditemukan.");
const stationNotFound = () => badRequest("VALIDATION_ERROR", "tps_id tidak ditemukan pada pemilu ini.", { field: "tps_id" });

const INT4_MAX = 2_147_483_647;

/** Null when there is no such election, also for a number the advisory lock key (int4) cannot hold. */
async function lockElectionRoll(tx: Tx, electionId: number): Promise<LockedElection | null> {
  if (electionId > INT4_MAX) return null;
  await lockRoll(tx, electionId);
  return lockElectionKeyShare(tx, electionId);
}

const hasVoted = () => forbidden("VOTER_HAS_VOTED", "Tidak dapat mengubah data pemilih yang sudah memilih.");

function mapWrite(e: unknown): never {
  if (e instanceof EnrolVotedError) throw hasVoted();
  if (e instanceof EnrolConflictError) {
    const field = e.conflicts[0]?.field ?? "nim";
    throw conflict("DUPLICATE", field === "email" ? "Email sudah digunakan akun lain" : "NIM sudah digunakan akun lain", { field });
  }
  if (sqlState(e) === "23503" && (e as { constraint?: string }).constraint === "election_voters_tps_fkey") throw stationNotFound();
  throw e;
}

const enrolmentVoter = async (tx: Tx, electionId: number, enrolmentId: number): Promise<{ id: number; nim: string } | null> =>
  (await tx.query<{ id: number; nim: string }>("SELECT voter_id AS id, nim FROM election_voters WHERE election_id = $1 AND id = $2", [electionId, enrolmentId])).rows[0] ?? null;

/** A row of the form: without a type, the voter keeps the one they have. */
export type UpsertRow = Omit<EnrolRow, "voterType"> & { voterType?: VoterType };

/** The type of a row, read under the voter's lock so another election cannot change it before the write. */
async function typedRow(tx: Tx, input: UpsertRow): Promise<EnrolRow> {
  let voterType = input.voterType;
  if (!voterType) {
    const known = (await tx.query<{ id: number }>("SELECT id FROM voters WHERE nim = $1", [input.nim])).rows.map((r) => r.id);
    voterType = (known.length > 0 ? (await lockAndReadVoters(tx, known))[0]?.voter_type : null) ?? "STUDENT";
  }
  const row: EnrolRow = { ...input, voterType };
  if (voterType === "STUDENT" && row.semester && row.cohortYear === undefined) row.cohortYear = jakartaYear() - Math.floor((row.semester - 1) / 2);
  return row;
}

/**
 * Go's upsert: enrols a new voter, or overwrites the given fields of one already on the roll. No one is added once
 * voting has ended, and a voter who has voted keeps their data.
 */
export async function upsertVoter(electionId: number, input: UpsertRow, actor: Actor) {
  try {
    return await withTx(async (tx) => {
      const election = await lockElectionRoll(tx, electionId);
      if (!election) throw electionNotFound();
      // Enrolments change under the roll lock only, so this answer holds until commit.
      const enrolled = (await tx.query("SELECT 1 FROM election_voters WHERE election_id = $1 AND nim = $2", [electionId, input.nim])).rows.length > 0;
      if (!enrolled && votingHasEnded(election, now())) {
        throw conflict("VOTING_ENDED", "Pemilih baru tidak dapat ditambahkan: pemungutan suara sudah berakhir.");
      }
      const row = await typedRow(tx, input);
      const e = await enrolVoter(tx, electionId, row, { existing: "update" });
      if (row.email && !e.createdAccount) await setAccountEmail(tx, { id: e.voterId, nim: row.nim }, row.email);
      await writeAudit(
        tx,
        audit(actor, e.createdEnrolment ? "voter.enrol" : "voter.update", e.voterId, {
          election_id: electionId,
          created_voter: e.createdVoter,
          created_account: e.createdAccount,
        }),
      );
      return {
        voter_id: e.voterId,
        election_voter_id: e.enrolmentId,
        status: e.status,
        voting_method: e.votingMethod,
        ...(e.tpsId !== null ? { tps_id: e.tpsId } : {}),
        created_voter: e.createdVoter,
        created_election_voter: e.createdEnrolment,
        duplicate_in_election: false,
      };
    }, { retry: true });
  } catch (e) {
    return mapWrite(e);
  }
}

export type VoterEdit = {
  fields: VoterFields;
  voterType?: VoterType;
  status?: RollStatus;
  votingMethod?: "ONLINE" | "TPS";
  tpsId?: number;
  isEligible?: boolean;
};

/**
 * Only a verification status is ever stored (C14). VOTED and BLOCKED are facts of `voter_status`: sending back what
 * already holds changes nothing (the edit page re-sends the whole form), anything else is refused, so a form can
 * neither mark someone as having voted nor blacklist without the blacklist action (DEV-E4).
 */
function storedStatus(status: RollStatus | undefined, vs: LockedVoterStatus): StoredStatus | null {
  if (status === undefined) return null;
  if (status === "VOTED") {
    if (vs.has_voted) return null;
    throw unprocessable("VALIDATION_ERROR", "Status VOTED hanya berasal dari pemungutan suara.", { field: "status" });
  }
  if (status === "BLOCKED") {
    if (!vs.is_eligible) return null;
    throw unprocessable("VALIDATION_ERROR", "Gunakan aksi blacklist untuk memblokir pemilih.", { field: "status" });
  }
  return status;
}

/** PATCH and PUT: one edit, all or nothing. Returns the enrolment, or null when it is not on this election's roll. */
export async function editVoter(electionId: number, enrolmentId: number, edit: VoterEdit, actor: Actor) {
  try {
    return await withTx(async (tx) => {
      if (!(await lockElectionRoll(tx, electionId))) return null;
      const voter = await enrolmentVoter(tx, electionId, enrolmentId);
      if (!voter) return null;
      const voterId = voter.id;
      const changesFields = Object.values(edit.fields).some((v) => v !== undefined);
      const editsVoter = changesFields || edit.voterType !== undefined;
      const current = editsVoter ? (await lockAndReadVoters(tx, [voterId]))[0] : null;
      const vs = (await lockVoterStatus(tx, electionId, [voterId]))[0];
      if (vs.has_voted && (changesFields || edit.isEligible !== undefined)) {
        throw hasVoted();
      }
      const status = storedStatus(edit.status, vs);
      if (current) {
        const merged = mergeVoter(await loadUnits(tx), current, current.nim, edit.voterType ?? current.voter_type ?? "STUDENT", edit.fields);
        await writeVoters(tx, [merged]);
      }
      // Always written: an edit moves the voter to the top of the list, as in Go.
      await tx.query(
        `UPDATE election_voters SET status = coalesce($3::election_voter_status, status), voting_method = coalesce($4::voting_method, voting_method),
                tps_id = coalesce($5::bigint, tps_id), updated_at = $6 WHERE election_id = $1 AND id = $2`,
        [electionId, enrolmentId, status, edit.votingMethod ?? null, edit.tpsId ?? null, now()],
      );
      const eligibility = edit.isEligible !== undefined && edit.isEligible !== vs.is_eligible ? edit.isEligible : null;
      if (eligibility !== null) await setEligible(tx, electionId, voterId, eligibility);
      if (editsVoter) await syncAccounts(tx, [voterId]);
      if (edit.fields.email !== undefined) await setAccountEmail(tx, voter, edit.fields.email);
      if (eligibility !== null) await setAccountActive(tx, voterId, eligibility);
      const changed = [
        ...Object.entries(edit.fields).filter(([, v]) => v !== undefined).map(([k]) => k),
        ...(["voterType", "votingMethod", "tpsId"] as const).filter((k) => edit[k] !== undefined),
        ...(status !== null ? ["status"] : []),
        ...(eligibility !== null ? ["isEligible"] : []),
      ];
      await writeAudit(tx, audit(actor, "voter.update", voterId, { election_id: electionId, fields: changed, ...(status ? { status } : {}), ...(eligibility !== null ? { is_eligible: eligibility } : {}) }));
      return readEnrolment(tx, electionId, { enrolmentId });
    }, { retry: true });
  } catch (e) {
    return mapWrite(e);
  }
}

/** Open check-ins end CANCELLED; one already past its lifetime is stored as what it was, EXPIRED (docs/tps-flow.md). */
async function cancelOpenCheckins(tx: Tx, electionId: number, voterId: number): Promise<number> {
  const open = await lockOpenCheckins(tx, electionId, voterId);
  if (open.length > 0) {
    await tx.query(
      `UPDATE tps_checkins
          SET status = CASE WHEN expires_at <= $2 THEN 'EXPIRED' ELSE 'CANCELLED' END::tps_checkin_status,
              cancelled_by = CASE WHEN expires_at <= $2 THEN NULL ELSE 'ADMIN' END,
              ended_at = $2
        WHERE id = ANY($1::bigint[])`,
      [open.map((c) => c.id), now()],
    );
  }
  return open.length;
}

/** The voter-side half of a blacklist. `has_voted` and the ballot are never touched (fix c, DEV-V7). */
async function setEligible(tx: Tx, electionId: number, voterId: number, eligible: boolean): Promise<void> {
  await tx.query("UPDATE voter_status SET is_eligible = $3 WHERE election_id = $1 AND voter_id = $2", [electionId, voterId, eligible]);
  if (!eligible) await cancelOpenCheckins(tx, electionId, voterId);
}

/** The account half: deactivated with its sessions revoked, or active again unless another election still blocks it. */
async function setAccountActive(tx: Tx, voterId: number, active: boolean): Promise<void> {
  const found = await tx.query<{ id: number }>("SELECT id FROM user_accounts WHERE voter_id = $1", [voterId]);
  const ids = await lockAccounts(tx, found.rows.map((r) => r.id));
  if (ids.length === 0) return;
  // Only under the account lock: a blacklist of another election holds it until it commits, so its block is seen here.
  if (active && (await tx.query("SELECT 1 FROM voter_status WHERE voter_id = $1 AND NOT is_eligible LIMIT 1", [voterId])).rows.length > 0) return;
  await tx.query("UPDATE user_accounts SET is_active = $2 WHERE id = ANY($1::bigint[])", [ids, active]);
  if (active) return;
  const sessions = await lockSessionsOfAccounts(tx, ids, { unrevokedOnly: true });
  if (sessions.length > 0) await tx.query("UPDATE user_sessions SET revoked_at = $2 WHERE id = ANY($1::bigint[])", [sessions, now()]);
}

export async function setBlacklisted(electionId: number, enrolmentId: number, blacklisted: boolean, reason: string | null, actor: Actor): Promise<void> {
  const missing = () => notFound("NOT_FOUND", "Pemilih tidak ditemukan");
  await withTx(async (tx) => {
    if (!(await lockElectionRoll(tx, electionId))) throw missing();
    const voterId = (await enrolmentVoter(tx, electionId, enrolmentId))?.id;
    if (voterId === undefined) throw missing();
    const vs = (await lockVoterStatus(tx, electionId, [voterId]))[0];
    // Not blacklisted: nothing to lift, and an account an admin deactivated for another reason stays that way.
    if (!blacklisted && vs.is_eligible) return;
    await setEligible(tx, electionId, voterId, !blacklisted);
    await setAccountActive(tx, voterId, !blacklisted);
    await writeAudit(tx, audit(actor, blacklisted ? "voter.blacklist" : "voter.unblacklist", voterId, { election_id: electionId, ...(reason ? { reason } : {}) }));
  }, { retry: true });
}

const inUse = () => conflict("VOTER_IN_USE", "Pemilih masih dirujuk oleh data lain. Coba lagi.");

/**
 * Takes the voter off this election's roll; refused once the voter has voted or voting has opened. A voter on no
 * other roll goes entirely, with the account (its sessions and codes cascade); the identity row stays, as master data.
 */
export async function deleteVoter(electionId: number, enrolmentId: number, actor: Actor): Promise<void> {
  const missing = () => notFound("VOTER_NOT_FOUND", "Pemilih tidak ditemukan.");
  try {
    await withTx(async (tx) => {
      const election = await lockElectionRoll(tx, electionId);
      const voter = election && (await enrolmentVoter(tx, electionId, enrolmentId));
      if (!election || !voter) throw missing();
      const voterId = voter.id;
      const vs = (await lockVoterStatus(tx, electionId, [voterId]))[0];
      if (vs.has_voted) throw forbidden("VOTER_HAS_VOTED", "Tidak dapat menghapus pemilih yang sudah memilih.");
      if (await votingHasOpened(tx, election)) {
        throw conflict("VOTER_LOCKED", "Pemilih tidak dapat dihapus: pemungutan suara sudah dibuka. Gunakan blacklist.");
      }
      const cancelled = await cancelOpenCheckins(tx, electionId, voterId);
      await tx.query("DELETE FROM tps_checkins WHERE election_id = $1 AND voter_id = $2", [electionId, voterId]);
      await tx.query("DELETE FROM voter_status WHERE election_id = $1 AND voter_id = $2", [electionId, voterId]);
      await tx.query("DELETE FROM election_voters WHERE election_id = $1 AND id = $2", [electionId, enrolmentId]);
      const elsewhere = (await tx.query("SELECT 1 FROM election_voters WHERE voter_id = $1 LIMIT 1", [voterId])).rows.length > 0;
      if (!elsewhere) {
        const own = await tx.query<{ id: number }>("SELECT id FROM user_accounts WHERE voter_id = $1 AND role IN ('STUDENT', 'LECTURER', 'STAFF')", [voterId]);
        const accounts = await lockAccounts(tx, own.rows.map((r) => r.id));
        await lockSessionsOfAccounts(tx, accounts);
        await tx.query("DELETE FROM user_accounts WHERE id = ANY($1::bigint[])", [accounts]);
        // Last, and not through lockVoters: a check-in elsewhere takes the voter's key lock after its voter_status.
        await tx.query("DELETE FROM voters WHERE id = $1", [voterId]);
      } else if (!vs.is_eligible) {
        // This election's blacklist goes with the enrolment; the account is free again unless another one blocks it.
        await setAccountActive(tx, voterId, true);
      }
      await writeAudit(tx, audit(actor, "voter.delete", voterId, { election_id: electionId, nim: voter.nim, removed_voter: !elsewhere, cancelled_checkins: cancelled }));
    }, { retry: true });
  } catch (e) {
    // The voter was put on another election's roll in the meantime.
    if (sqlState(e) === "23503") throw inUse();
    throw e;
  }
}
