import { requireAuth } from "@/server/auth/require-auth";
import { rawJson, route } from "@/server/http";
import { archiveElection } from "@/server/election/admin";
import { electionIdParam } from "@/server/election/http";

export const dynamic = "force-dynamic";

/** POST /api/v1/admin/elections/{electionID}/actions/archive */
export const POST = route<{ electionID: string }>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  const e = await archiveElection(electionIdParam(params.electionID), { accountId: me.accountId, requestId });
  return rawJson({ success: true, data: { id: e.id, status: e.status } });
});
