import { requireAuth } from "@/server/auth/require-auth";
import { badRequest, ok, route } from "@/server/http";
import { liveCount } from "@/server/monitoring";
import { parsePositiveId } from "@/server/params";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/monitoring/live-count/{electionID}: turnout, and the published totals once sealed (DEV-O1). */
export const GET = route<{ electionID: string }>(async (req, { params }) => {
  await requireAuth(req, "admin");
  const id = parsePositiveId(params.electionID);
  if (id === null) throw badRequest("INVALID_REQUEST", "Invalid election ID");
  return ok(await liveCount(id));
});
