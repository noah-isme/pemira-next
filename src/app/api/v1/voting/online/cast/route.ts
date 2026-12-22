import { requireAuth } from "@/server/auth/require-auth";
import { ok, route } from "@/server/http";
import { castOnline } from "@/server/voting/cast";
import { castKeyHash, readVotingBody, requireIdempotencyKey, requireIds, requireVotingVoter } from "@/server/voting/http";
import { takeCastAttempt } from "@/server/voting/throttle";

export const dynamic = "force-dynamic";

/** POST /api/v1/voting/online/cast, header `Idempotency-Key`. Answers the time and the method, never the choice. */
export const POST = route(
  async (req) => {
    const voterId = requireVotingVoter(await requireAuth(req));
    const { election_id, candidate_id } = requireIds(await readVotingBody(req), ["election_id", "candidate_id"], "election_id dan candidate_id wajib diisi.");
    const keyHash = castKeyHash(election_id, voterId, requireIdempotencyKey(req));
    await takeCastAttempt(election_id, voterId);
    return ok(await castOnline({ electionId: election_id, voterId, candidateId: candidate_id, keyHash }));
  },
  { audit5xx: "voting.online_cast" },
);
