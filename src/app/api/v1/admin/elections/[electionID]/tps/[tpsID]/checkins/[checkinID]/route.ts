import { ok, route } from "@/server/http";
import { getCheckin } from "@/server/tps/panel";
import { checkinIdParam, requirePanel, type CheckinParams } from "@/server/tps/panel-http";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/elections/{electionID}/tps/{tpsID}/checkins/{checkinID} */
export const GET = route<CheckinParams>(async (req, { params, requestId }) => {
  const { electionId, tpsId } = await requirePanel(req, params, requestId);
  return ok({ checkin: await getCheckin(electionId, tpsId, checkinIdParam(params.checkinID)) });
});
