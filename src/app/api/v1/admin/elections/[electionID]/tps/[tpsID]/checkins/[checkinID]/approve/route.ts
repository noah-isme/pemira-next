import { mapElectionErrors } from "@/server/election/http";
import { ok, route } from "@/server/http";
import { approveCheckin } from "@/server/tps/checkin";
import { checkinIdParam, requirePanel, type CheckinParams } from "@/server/tps/panel-http";

export const dynamic = "force-dynamic";

/** POST /api/v1/admin/elections/{electionID}/tps/{tpsID}/checkins/{checkinID}/approve (T4). */
export const POST = route<CheckinParams>(
  async (req, { params, requestId }) => {
    const { actor, electionId, tpsId } = await requirePanel(req, params, requestId);
    const ref = { id: checkinIdParam(params.checkinID), electionId, tpsId };
    return ok({ checkin: await mapElectionErrors(() => approveCheckin(ref, actor)) });
  },
  { audit5xx: "tps.checkin.approve" },
);
