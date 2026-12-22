import { requireAuth } from "@/server/auth/require-auth";
import { now } from "@/server/clock";
import { rawJson, route } from "@/server/http";
import { adminCurrentPhase, openVoting, toGeneralInfo } from "@/server/election/admin";
import { electionIdParam } from "@/server/election/http";

export const dynamic = "force-dynamic";

/** POST /api/v1/admin/elections/{electionID}/actions/open-voting */
export const POST = route<{ electionID: string }>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  const e = await openVoting(electionIdParam(params.electionID), { accountId: me.accountId, requestId });
  return rawJson({ success: true, data: { id: e.id, status: e.status, current_phase: adminCurrentPhase(e, now()), voting_window: toGeneralInfo(e).voting_window } });
});
