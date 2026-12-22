import { readBody } from "@/server/election/admin-http";
import { ok, route } from "@/server/http";
import { rejectCheckin } from "@/server/tps/checkin";
import { checkinIdParam, reasonField, requirePanel, type CheckinParams } from "@/server/tps/panel-http";

export const dynamic = "force-dynamic";

/** POST /api/v1/admin/elections/{electionID}/tps/{tpsID}/checkins/{checkinID}/reject (T5). */
export const POST = route<CheckinParams>(
  async (req, { params, requestId }) => {
    const { actor, electionId, tpsId } = await requirePanel(req, params, requestId);
    const ref = { id: checkinIdParam(params.checkinID), electionId, tpsId };
    return ok({ checkin: await rejectCheckin(ref, reasonField(await readBody(req)), actor) });
  },
  { audit5xx: "tps.checkin.reject" },
);
