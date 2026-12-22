import { requireAuth } from "@/server/auth/require-auth";
import { route } from "@/server/http";
import { exportRoll } from "@/server/roll/export";
import { idParam, rollFilter } from "@/server/roll/http";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** GET /api/v1/admin/elections/{electionID}/voters/export: the roll as XLSX, streamed, with the filters of the list. */
export const GET = route<{ electionID: string }>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  const electionId = idParam(params.electionID, "electionID tidak valid.", "INVALID_REQUEST");
  return exportRoll(electionId, rollFilter(new URL(req.url)), { accountId: me.accountId, sessionId: me.sessionId, requestId });
});
