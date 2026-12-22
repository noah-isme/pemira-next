import "server-only";
import { now } from "../clock";
import { withTx, type Tx } from "../db";
import { getCurrentElection } from "../election/public";
import { ApiError, conflict, unprocessable } from "../http/errors";
import { lockElectionKeyShare, lockOpenCheckins, lockVoterStatus, rereadElection } from "../locks";
import { assertEligible, checkinExpired, tpsNotEnabled, votingClosed, votingNotOpen } from "../tps/checkin";
import { answerWithoutLocks, confirmationOfEarlierCast, recordVote, withoutRowValues, type CastConfirmation } from "./cast";
import { votingHasEnded, votingIsOpen } from "./window";

/**
 * The station cast (T9 of docs/tps-flow.md) on the engine of ./cast.ts: same locks, same ballot, same idempotency
 * key. It needs an APPROVED, unexpired check-in of this voter, takes the station from it and nowhere else, and marks
 * it USED in the transaction that records the vote. Secrecy: see ./cast.ts.
 */
export type StationCast = { electionId: number; voterId: number; candidateId: number; keyHash: string };
export type StationConfirmation = CastConfirmation & { tps: { id: number; name: string } | null };

/** The confirmation with the station's name; null when the recorded vote was an online one. */
async function withStation(tx: Tx, confirmation: CastConfirmation, tpsId: number | null): Promise<StationConfirmation> {
  const tps = tpsId === null ? null : (await tx.query<{ id: number; name: string }>("SELECT id, name FROM tps WHERE id = $1", [tpsId])).rows[0];
  return { ...confirmation, tps };
}

export async function castAtStationInTx(tx: Tx, c: StationCast): Promise<StationConfirmation> {
  const recorded = await answerWithoutLocks(tx, c.electionId, c.voterId, (ended) => (ended ? votingClosed() : votingNotOpen()));
  if (recorded) return withStation(tx, confirmationOfEarlierCast(recorded, c.keyHash)!, recorded.tps_id);
  if (!(await lockElectionKeyShare(tx, c.electionId))) throw votingNotOpen();
  const vs = (await lockVoterStatus(tx, c.electionId, [c.voterId]))[0];
  // Before the check-in: after a committed cast it is USED, and the retry must still get the confirmation.
  const earlier = vs && confirmationOfEarlierCast(vs, c.keyHash);
  if (earlier) return withStation(tx, earlier, vs.tps_id);

  const checkin = (await lockOpenCheckins(tx, c.electionId, c.voterId))[0]; // at most one: ux_tps_checkins_one_open
  // Read after the locks are held: a cast that waited past the end (also one moved meanwhile), or past its check-in's
  // lifetime, is late too.
  const election = await rereadElection(tx, c.electionId);
  const at = now();
  if (votingHasEnded(election, at)) throw votingClosed();
  if (!votingIsOpen(election, at)) throw votingNotOpen();
  if (!election.tps_enabled) throw tpsNotEnabled();
  assertEligible(vs);
  if (checkin && checkin.expires_at <= at) throw checkinExpired();
  if (checkin?.status !== "APPROVED") throw conflict("CHECKIN_REQUIRED", "Check-in Anda belum disetujui petugas TPS.");

  await tx.query("UPDATE tps_checkins SET status = 'USED', used_at = $2, ended_at = $2 WHERE id = $1", [checkin.id, at]);
  return withStation(tx, await recordVote(tx, { ...c, method: "TPS", tpsId: checkin.tps_id, at }), checkin.tps_id);
}

export async function castAtStation(c: StationCast): Promise<StationConfirmation> {
  try {
    return await withTx((tx) => castAtStationInTx(tx, c), { retry: true });
  } catch (e) {
    if (e instanceof ApiError && e.code === "CANDIDATE_NOT_FOUND") throw unprocessable("CANDIDATE_INVALID", "Kandidat tidak dapat dipilih pada pemilu ini.");
    throw withoutRowValues(e);
  }
}

/** The election a station cast is for: the current one, opened first when its start has come. */
export const stationCastElection = async (): Promise<number> => (await getCurrentElection()).id;
