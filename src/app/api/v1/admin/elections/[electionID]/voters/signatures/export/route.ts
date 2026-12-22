import { requireAuth } from "@/server/auth/require-auth";
import { route } from "@/server/http";
import { exportSignatures } from "@/server/roll/export";
import { idParam, sheetRequest } from "@/server/roll/http";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** GET /api/v1/admin/elections/{electionID}/voters/signatures/export?tps_id=|faculty_code=[&part=]: at most 200 voters, streamed. */
export const GET = route<{ electionID: string }>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  const electionId = idParam(params.electionID, "electionID tidak valid.");
  const { group, part } = sheetRequest(new URL(req.url));
  return exportSignatures(electionId, group, part, { accountId: me.accountId, sessionId: me.sessionId, requestId });
});
