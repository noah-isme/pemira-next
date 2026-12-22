import { requireAuth } from "@/server/auth/require-auth";
import { mapElectionErrors } from "@/server/election/http";
import { getCurrentElection } from "@/server/election/public";
import { badRequest, ok, route } from "@/server/http";
import { parsePositiveId } from "@/server/params";
import { requireVotingVoter } from "@/server/voting/http";
import { getReceipt } from "@/server/voting/receipt";

export const dynamic = "force-dynamic";

/** GET /api/v1/voting/receipt[?election_id=]: time and method of the caller's vote, and whether it is signed (default: the current election). */
export const GET = route(async (req) => {
  const voterId = requireVotingVoter(await requireAuth(req));
  const asked = new URL(req.url).searchParams.get("election_id");
  const electionId = asked === null ? (await mapElectionErrors(getCurrentElection)).id : parsePositiveId(asked);
  if (electionId === null) throw badRequest("VALIDATION_ERROR", "election_id tidak valid.");
  return ok(await getReceipt(electionId, voterId));
});
