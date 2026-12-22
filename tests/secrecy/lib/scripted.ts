/**
 * The scripted election of the attack suites, in the target seed's open election 1: 600 voters, 480 through the real
 * online cast and 120 at two stations through `recordVote`, three candidates with shares 40/30/30, over the five days
 * the seeded window has been open. Returns the ground truth, voter to candidate.
 */
import { sessionCookie } from "../../integration/support/session";
import { enrolMany, key } from "../../integration/support/voting";
import { seeded, shuffled } from "./score";

export const ELECTION = 1;
export const CANDIDATES = 3;
export const VOTERS = 600;

export async function scriptedElection(): Promise<Map<number, number>> {
  const { withTx } = await import("@/server/db");
  const { withClock } = await import("@/server/clock");
  const L = await import("@/server/locks");
  const { castOnline, recordVote } = await import("@/server/voting/cast");
  const { castKeyHash } = await import("@/server/voting/http");
  const { issueVoterQr } = await import("@/server/voting/voter-qr");
  const truth = new Map<number, number>();
  const people = await enrolMany(VOTERS);
  const random = seeded(22);
  const order = shuffled(people, random); // nobody votes in the order of their ids
  const start = Date.now() - 5 * 86_400_000 + 60_000;
  const step = Math.floor((5 * 86_400_000 - 120_000) / VOTERS);
  for (const [i, p] of order.entries()) {
    const candidate = [1, 1, 1, 1, 2, 2, 2, 3, 3, 3][Math.floor(random() * 10)];
    truth.set(p.voterId, candidate);
    const at = new Date(start + i * step);
    if (i % 5 === 0) {
      const tpsId = 1 + ((i / 5) % 2);
      await withTx(async (tx) => {
        await L.lockElectionKeyShare(tx, ELECTION);
        await L.lockVoterStatus(tx, ELECTION, [p.voterId]);
        await tx.query(
          `INSERT INTO tps_checkins (election_id, tps_id, voter_id, status, source, scan_at, expires_at, approved_at, used_at, ended_at)
           VALUES ($1, $2, $3, 'USED', 'OPERATOR_SCAN', $4::timestamptz - interval '3 minutes', $4::timestamptz + interval '7 minutes', $4::timestamptz - interval '2 minutes', $4, $4)`,
          [ELECTION, tpsId, p.voterId, at],
        );
        await recordVote(tx, { electionId: ELECTION, voterId: p.voterId, candidateId: candidate, keyHash: castKeyHash(ELECTION, p.voterId, key()), at, method: "TPS", tpsId });
      });
    } else {
      // Some voters first opened their station QR or signed in, so those tables hold rows of theirs too.
      if (i % 7 === 0) await withClock(new Date(at.getTime() - 60_000), () => issueVoterQr(p.voterId));
      if (i % 11 === 0) await sessionCookie(p.accountId);
      await withClock(at, () => castOnline({ electionId: ELECTION, voterId: p.voterId, candidateId: candidate, keyHash: castKeyHash(ELECTION, p.voterId, key()) }));
    }
  }
  return truth;
}
