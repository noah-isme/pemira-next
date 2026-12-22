import { requireAuth } from "@/server/auth/require-auth";
import { mapElectionErrors } from "@/server/election/http";
import { ok, route } from "@/server/http";
import { getVoterTpsStatus } from "@/server/tps/status";
import { requireVoterId } from "@/server/voter/http";

export const dynamic = "force-dynamic";

/** GET /api/v1/voting/tps/status: polled by the voter's phone while it waits for the operator. */
export const GET = route(async (req) => {
  const voterId = requireVoterId(await requireAuth(req), "Akses ditolak. Hanya untuk pemilih.");
  return ok(await mapElectionErrors(() => getVoterTpsStatus(voterId)));
});
