import "server-only";
import { randomBytes } from "node:crypto";
import { PUBLIC_STATUSES } from "../candidate/public";
import { jakartaMidnight, now } from "../clock";
import { sqlState, withTx, type Tx } from "../db";
import { applyLazyStatus, getElectionRow } from "../election/public";
import { badRequest, conflict, forbidden, notFound } from "../http/errors";
import { lockCastsOf, lockElectionCandidates, lockElectionKeyShare, lockOpenCheckins, lockVoterStatus, rereadElection, type LockedVoterStatus } from "../locks";
import { openingIsDue, votingHasEnded, votingIsOpen, type VotingWindow } from "./window";

/**
 * The vote engine (plan "In the vote engine"; port of pemira-api/internal/voting/service.go castVote).
 *
 * Locks, per the lock table's "Cast" row: the voter's own cast lock, election FOR KEY SHARE, the voter's `voter_status` FOR UPDATE, the
 * voter's open check-ins FOR UPDATE; then every candidate of the election FOR KEY SHARE. Everything is decided under them, the end of voting included.
 *
 * Secrecy: the ballot (`votes`) carries a random id, a random `bl_` ballot id and the UTC+7 day, and nothing that
 * exists on the voter side; the exact time and the hash of the idempotency key are written on the voter side only.
 * No answer, error, log line or audit row of this module names a candidate or a ballot.
 */
export type VoteMethod = "ONLINE" | "TPS";
/** Everything a voter is ever told about a recorded vote. */
export type CastConfirmation = { voted: true; method: VoteMethod; voted_at: Date };

const electionNotFound = () => notFound("ELECTION_NOT_FOUND", "Pemilu aktif tidak ditemukan.");
const electionNotOpen = () => badRequest("ELECTION_NOT_OPEN", "Pemilu belum dibuka atau sudah ditutup untuk voting.");
const channelNotAllowed = () => badRequest("CHANNEL_NOT_ALLOWED", "Metode voting ini tidak diizinkan untuk pemilu ini.");
const notEligible = () => forbidden("VOTER_NOT_ELIGIBLE", "Anda tidak terdaftar sebagai pemilih pada pemilu ini.");
const candidateNotFound = () => notFound("CANDIDATE_NOT_FOUND", "Kandidat tidak ditemukan untuk pemilu ini.");
const alreadyVoted = (c: CastConfirmation) =>
  conflict("ALREADY_VOTED", "Anda sudah memberikan suara pada pemilu ini.", { method: c.method, voted_at: c.voted_at });

export type RecordedStatus = Pick<LockedVoterStatus, "has_voted" | "voting_method" | "voted_at" | "cast_idempotency_key_hash">;

/**
 * Decides a repeated cast, before anything else is checked: the same key gets the confirmation of the recorded
 * vote (its response was lost), another key is refused with the same facts. Null when the voter has not voted.
 */
export function confirmationOfEarlierCast(vs: RecordedStatus, keyHash: string): CastConfirmation | null {
  if (!vs.has_voted) return null;
  const confirmation: CastConfirmation = { voted: true, method: vs.voting_method as VoteMethod, voted_at: vs.voted_at! };
  if (vs.cast_idempotency_key_hash !== keyHash) throw alreadyVoted(confirmation);
  return confirmation;
}

export type Ballot = { electionId: number; voterId: number; candidateId: number; keyHash: string; at: Date } & (
  | { method: "ONLINE"; tpsId: null }
  | { method: "TPS"; tpsId: number }
);

/**
 * Writes one vote: the ballot, then the voter side, as separate statements of the caller's transaction, which holds
 * the locks above and has decided that this voter may cast now.
 */
export async function recordVote(tx: Tx, b: Ballot): Promise<CastConfirmation> {
  const candidates = await lockElectionCandidates(tx, b.electionId);
  const chosen = candidates.find((c) => c.id === b.candidateId);
  if (!chosen || chosen.deleted || !(PUBLIC_STATUSES as readonly string[]).includes(chosen.status)) throw candidateNotFound();
  await tx.query(
    `INSERT INTO votes (election_id, candidate_id, token_hash, channel, tps_id, cast_at)
     VALUES ($1, $2, $3, $4::vote_channel, $5, $6)`,
    [b.electionId, b.candidateId, `bl_${randomBytes(16).toString("hex")}`, b.method, b.tpsId, jakartaMidnight(b.at)],
  );
  await tx.query(
    `UPDATE voter_status
        SET has_voted = true, voting_method = $3::voting_method, tps_id = $4, voted_at = $5, cast_idempotency_key_hash = $6
      WHERE election_id = $1 AND voter_id = $2`,
    [b.electionId, b.voterId, b.method, b.tpsId, b.at, b.keyHash],
  );
  await tx.query("UPDATE election_voters SET voted_at = $3 WHERE election_id = $1 AND voter_id = $2", [b.electionId, b.voterId, b.at]);
  return { voted: true, method: b.method, voted_at: b.at };
}

/** T10 of docs/tps-flow.md: open check-ins end CANCELLED; one already past its lifetime is stored as what it was, EXPIRED. */
async function cancelOpenCheckins(tx: Tx, electionId: number, voterId: number, at: Date): Promise<void> {
  const open = await lockOpenCheckins(tx, electionId, voterId);
  if (open.length === 0) return;
  await tx.query(
    `UPDATE tps_checkins
        SET status = CASE WHEN expires_at <= $2 THEN 'EXPIRED' ELSE 'CANCELLED' END::tps_checkin_status,
            cancelled_by = CASE WHEN expires_at <= $2 THEN NULL ELSE 'ONLINE_CAST' END,
            ended_at = $2
      WHERE id = ANY($1::bigint[])`,
    [open.map((c) => c.id), at],
  );
}

export type OnlineCast = { electionId: number; voterId: number; candidateId: number; keyHash: string };

type Standing = VotingWindow & RecordedStatus & { tps_id: number | null };

const standingOf = async (tx: Tx, electionId: number, voterId: number): Promise<Standing | undefined> =>
  (
    await tx.query<Standing>(
      `SELECT e.status::text AS status, e.voting_start_at, e.voting_end_at, e.admin_closed_at, e.sealed_at,
              vs.voting_method::text AS voting_method, vs.tps_id, vs.voted_at, vs.cast_idempotency_key_hash, coalesce(vs.has_voted, false) AS has_voted
         FROM elections e LEFT JOIN voter_status vs ON vs.election_id = e.id AND vs.voter_id = $2 WHERE e.id = $1`,
      [electionId, voterId],
    )
  ).rows[0];

/**
 * What a cast can be answered without locking the election, so that voters who keep sending do not hold up a close or
 * a seal, whose FOR UPDATE waits as long as key-share locks keep overlapping:
 * - the voter has voted: what is recorded, for `confirmationOfEarlierCast` (a recorded vote never changes);
 * - voting is not open: the refusal. It tells the client that no vote is recorded, so it must be true of a cast sent
 *   earlier too. It is decided under the voter's cast lock, which every cast holds from before its own look at the
 *   voting window until it commits: no cast is undecided then, and a later one will find voting not open.
 * Null: voting is open. The cast goes on, still with the cast lock, and decides everything again under the locks.
 */
export async function answerWithoutLocks(tx: Tx, electionId: number, voterId: number, refusal: (ended: boolean) => Error): Promise<(RecordedStatus & { tps_id: number | null }) | null> {
  const acceptsNow = (e: Standing | undefined, at: Date) => !e || votingIsOpen(e, at) || openingIsDue(e, at);
  const first = await standingOf(tx, electionId, voterId);
  if (first?.has_voted) return first;
  const open = acceptsNow(first, now());
  await lockCastsOf(tx, voterId);
  if (open) return null;
  const e = await standingOf(tx, electionId, voterId);
  if (e?.has_voted) return e;
  const at = now();
  if (!e || acceptsNow(e, at)) return null;
  throw refusal(votingHasEnded(e, at));
}

/** The transaction of an online cast. `opening_due`: nothing written; the stored status still has to be opened. */
export async function castOnlineInTx(tx: Tx, c: OnlineCast): Promise<CastConfirmation | "opening_due"> {
  const recorded = await answerWithoutLocks(tx, c.electionId, c.voterId, electionNotOpen);
  if (recorded) return confirmationOfEarlierCast(recorded, c.keyHash)!;
  if (!(await lockElectionKeyShare(tx, c.electionId))) throw electionNotFound();
  const vs = (await lockVoterStatus(tx, c.electionId, [c.voterId]))[0];
  const earlier = vs && confirmationOfEarlierCast(vs, c.keyHash);
  if (earlier) return earlier;
  // Read after the locks are held: a cast that waited past the end, or for which the end was moved meanwhile, is late too.
  const election = await rereadElection(tx, c.electionId);
  const at = now();
  if (!votingIsOpen(election, at)) {
    if (openingIsDue(election, at)) return "opening_due";
    throw electionNotOpen();
  }
  if (!election.online_enabled) throw channelNotAllowed();
  if (!vs?.is_eligible) throw notEligible();
  await cancelOpenCheckins(tx, c.electionId, c.voterId, at);
  return recordVote(tx, { ...c, method: "ONLINE", tpsId: null, at });
}

/**
 * A server error of the vote transaction without the row values PostgreSQL puts in its `detail` ("Failing row
 * contains (...)"), which would carry the ballot into the logs.
 */
export function withoutRowValues(e: unknown): unknown {
  const state = sqlState(e);
  if (!state || (e as Error).name === "CommitConstraintError") return e;
  const constraint = (e as { constraint?: string }).constraint;
  return new Error(`vote transaction failed: SQLSTATE ${state}${constraint ? ` (${constraint})` : ""}`);
}

export async function castOnline(c: OnlineCast): Promise<CastConfirmation> {
  const attempt = () => withTx((tx) => castOnlineInTx(tx, c), { retry: true });
  try {
    let result = await attempt();
    if (result === "opening_due") {
      // The first cast at the scheduled start may come before any poll has opened the election (Go: ensureElectionStatus).
      const election = await getElectionRow(c.electionId);
      if (election) await applyLazyStatus(election);
      result = await attempt();
      if (result === "opening_due") throw electionNotOpen();
    }
    return result;
  } catch (e) {
    throw withoutRowValues(e);
  }
}
