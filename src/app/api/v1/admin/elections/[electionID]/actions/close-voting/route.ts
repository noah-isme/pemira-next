import { requireAuth } from "@/server/auth/require-auth";
import { now } from "@/server/clock";
import { rawJson, route } from "@/server/http";
import { adminCurrentPhase, closeVoting } from "@/server/election/admin";
import { electionIdParam } from "@/server/election/http";
import { toSealAnswer } from "@/server/results";

export const dynamic = "force-dynamic";

/** POST /api/v1/admin/elections/{electionID}/actions/close-voting: closes, expires open check-ins and seals. */
export const POST = route<{ electionID: string }>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  const { election: e, seal } = await closeVoting(electionIdParam(params.electionID), { accountId: me.accountId, requestId });
  return rawJson({ success: true, data: { id: e.id, status: e.status, current_phase: adminCurrentPhase(e, now()), seal: toSealAnswer(seal) } });
});
