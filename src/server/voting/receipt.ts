import "server-only";
import { withTx, type Tx } from "../db";
import { castUndecided } from "../locks";
import type { VoteMethod } from "./cast";

type Recorded = { has_voted: boolean; method: VoteMethod | null; voted_at: Date | null; signed: boolean };
/** `pending`: no vote is recorded yet, but one may be this very moment, so "no" is not an answer to rely on: ask again. */
export type Receipt = Recorded & { pending: boolean };

const read = async (tx: Tx, electionId: number, voterId: number): Promise<Recorded | undefined> =>
  (
    await tx.query<Recorded>(
      `SELECT has_voted, voting_method::text AS method, voted_at, digital_signature_path IS NOT NULL AS signed
         FROM voter_status WHERE election_id = $1 AND voter_id = $2`,
      [electionId, voterId],
    )
  ).rows[0];

/**
 * `GET /voting/receipt`: that a vote was recorded, when and how, and whether the voter has signed for it; read from the
 * voter side, never from `votes`. Asked after the end of voting (or of the check-in), an answer with neither
 * `has_voted` nor `pending` is final: a cast holds the voter's cast lock from before it looks at the voting window until
 * it commits (./cast.ts), so none is undecided, and a later one is refused.
 */
export async function getReceipt(electionId: number, voterId: number): Promise<Receipt> {
  return withTx(async (tx) => {
    const seen = await read(tx, electionId, voterId);
    if (!seen) return { has_voted: false, method: null, voted_at: null, signed: false, pending: false };
    if (seen.has_voted) return { ...seen, pending: false };
    if (await castUndecided(tx, voterId)) return { ...seen, pending: true };
    return { ...((await read(tx, electionId, voterId)) ?? seen), pending: false }; // again: one may have committed meanwhile
  });
}
