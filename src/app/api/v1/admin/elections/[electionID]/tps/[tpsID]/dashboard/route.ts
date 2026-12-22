import { ok, route } from "@/server/http";
import { getDashboard } from "@/server/tps/panel";
import { requirePanel, type StationParams } from "@/server/tps/panel-http";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/elections/{electionID}/tps/{tpsID}/dashboard */
export const GET = route<StationParams>(async (req, { params, requestId }) => {
  const { me, electionId, tpsId } = await requirePanel(req, params, requestId);
  return ok(await getDashboard(electionId, tpsId, me));
});
