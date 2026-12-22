import "server-only";
import { CAST_LIMIT_PER_VOTER } from "@/config/voting";
import { increment, windowOf } from "../auth/throttle";
import { now } from "../clock";
import { query } from "../db";
import { tooManyRequests } from "../http/errors";

/**
 * One cast of a voter, counted in `auth_throttle` before the vote's transaction begins. The counter is the voter's own
 * row in a statement of its own, so voters never wait for each other here, and nothing is held when the vote locks.
 *
 * Whoever has voted goes on over the limit too: the engine answers them from a plain read, without a lock, and that
 * answer is the confirmation they are asking for. The refusal of anyone else does not say that no vote is recorded (an
 * earlier cast may be committing), and the client does not take it as that.
 */
export async function takeCastAttempt(electionId: number, voterId: number): Promise<void> {
  const at = now();
  const w = windowOf(at, 60);
  if ((await increment("cast.voter", String(voterId), w.start, at)) <= CAST_LIMIT_PER_VOTER) return;
  const { rows } = await query<{ has_voted: boolean }>("SELECT has_voted FROM voter_status WHERE election_id = $1 AND voter_id = $2", [electionId, voterId]);
  if (rows[0]?.has_voted) return;
  throw tooManyRequests(w.retryAfterSeconds, "RATE_LIMITED", "Terlalu banyak kiriman. Status suara belum pasti; tunggu sebentar, lalu kirim ulang untuk memastikannya.");
}
