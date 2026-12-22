import { readBody } from "@/server/election/admin-http";
import { mapElectionErrors } from "@/server/election/http";
import { ok, route } from "@/server/http";
import { checkInByOperator, voterByNim } from "@/server/tps/checkin";
import { nimField, requirePanel, takeCheckinAttempt, type StationParams } from "@/server/tps/panel-http";

export const dynamic = "force-dynamic";

/** POST /api/v1/admin/elections/{electionID}/tps/{tpsID}/checkin/manual: the operator typed the NIM (T3). */
export const POST = route<StationParams>(
  async (req, { params, requestId }) => {
    const { actor, electionId, tpsId } = await requirePanel(req, params, requestId);
    const nim = nimField(await readBody(req));
    await takeCheckinAttempt(req, `nim:${nim}`);
    const voterId = await voterByNim(electionId, tpsId, nim);
    const r = await mapElectionErrors(() => checkInByOperator({ electionId, tpsId, voterId, source: "OPERATOR_MANUAL" }, actor));
    return ok(r, r.created ? 201 : 200);
  },
  { audit5xx: "tps.checkin.manual" },
);
