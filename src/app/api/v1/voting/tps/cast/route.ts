import { requireAuth } from "@/server/auth/require-auth";
import { mapElectionErrors } from "@/server/election/http";
import { ok, route } from "@/server/http";
import { requireVoterId } from "@/server/voter/http";
import { castKeyHash, readVotingBody, requireIdempotencyKey, requireIds } from "@/server/voting/http";
import { takeCastAttempt } from "@/server/voting/throttle";
import { castAtStation, stationCastElection } from "@/server/voting/tps-cast";

export const dynamic = "force-dynamic";

/** POST /api/v1/voting/tps/cast, header `Idempotency-Key`. Answers time, method and station, never the choice. */
export const POST = route(
  async (req) => {
    const voterId = requireVoterId(await requireAuth(req), "Akses ditolak. Hanya untuk pemilih.");
    const key = requireIdempotencyKey(req);
    const { candidate_id } = requireIds(await readVotingBody(req), ["candidate_id"], "candidate_id wajib diisi.");
    const electionId = await mapElectionErrors(stationCastElection);
    await takeCastAttempt(electionId, voterId);
    return ok(await castAtStation({ electionId, voterId, candidateId: candidate_id, keyHash: castKeyHash(electionId, voterId, key) }));
  },
  { audit5xx: "voting.tps_cast" },
);
