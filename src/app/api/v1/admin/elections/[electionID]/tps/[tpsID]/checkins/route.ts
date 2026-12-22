import { ok, route } from "@/server/http";
import { listCheckins } from "@/server/tps/panel";
import { listQuery, requirePanel, type StationParams } from "@/server/tps/panel-http";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/elections/{electionID}/tps/{tpsID}/checkins?status=OPEN|ALL|<state>&limit=&before= (polled). */
export const GET = route<StationParams>(async (req, { params, requestId }) => {
  const { electionId, tpsId } = await requirePanel(req, params, requestId);
  return ok(await listCheckins(electionId, tpsId, listQuery(new URL(req.url))));
});
