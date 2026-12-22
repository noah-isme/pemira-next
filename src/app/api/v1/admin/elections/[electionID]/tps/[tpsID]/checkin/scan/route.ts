import { readBody } from "@/server/election/admin-http";
import { mapElectionErrors } from "@/server/election/http";
import { ok, route } from "@/server/http";
import { checkInByOperator } from "@/server/tps/checkin";
import { claimedVoter, qrPayload, requirePanel, takeCheckinAttempt, type StationParams } from "@/server/tps/panel-http";
import { verifyVoterQr } from "@/server/voting/voter-qr";

export const dynamic = "force-dynamic";

/** POST /api/v1/admin/elections/{electionID}/tps/{tpsID}/checkin/scan: the operator scanned a voter's QR (T2). */
export const POST = route<StationParams>(
  async (req, { params, requestId }) => {
    const { actor, electionId, tpsId } = await requirePanel(req, params, requestId);
    const payload = qrPayload(await readBody(req));
    const claimed = claimedVoter(payload);
    await takeCheckinAttempt(req, claimed && `scan:${claimed}`);
    const { voterId } = await verifyVoterQr(payload, electionId);
    const r = await mapElectionErrors(() => checkInByOperator({ electionId, tpsId, voterId, source: "OPERATOR_SCAN" }, actor));
    return ok(r, r.created ? 201 : 200);
  },
  { audit5xx: "tps.checkin.scan" },
);
