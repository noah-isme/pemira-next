import { ok, route } from "@/server/http";
import { getTimeline } from "@/server/tps/panel";
import { requirePanel, type StationParams } from "@/server/tps/panel-http";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/elections/{electionID}/tps/{tpsID}/stats/timeline */
export const GET = route<StationParams>(async (req, { params, requestId }) => {
  const { electionId, tpsId } = await requirePanel(req, params, requestId);
  return ok({ points: await getTimeline(electionId, tpsId) });
});
