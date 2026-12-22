import { requireAuth } from "@/server/auth/require-auth";
import { readBody } from "@/server/election/admin-http";
import { mapElectionErrors } from "@/server/election/http";
import { ok, route } from "@/server/http";
import { checkInByVoter } from "@/server/tps/checkin";
import { qrPayload, takeCheckinAttempt } from "@/server/tps/panel-http";
import { resolveStationQr } from "@/server/tps/station-qr";
import { requireVoterId } from "@/server/voter/http";

export const dynamic = "force-dynamic";

/** POST /api/v1/tps/checkin/scan: the voter scanned a station's QR (T1). */
export const POST = route(
  async (req, { requestId }) => {
    const me = await requireAuth(req);
    const voterId = requireVoterId(me, "Akses ditolak. Hanya untuk pemilih.");
    await takeCheckinAttempt(req, `self:${voterId}`);
    const qr = await resolveStationQr(qrPayload(await readBody(req)));
    const actor = { accountId: me.accountId, requestId };
    const r = await mapElectionErrors(() => checkInByVoter({ electionId: qr.election_id, tpsId: qr.tps_id, qrId: qr.qr_id, voterId }, actor));
    return ok(r, r.created ? 201 : 200);
  },
  { audit5xx: "tps.checkin.scan" },
);
