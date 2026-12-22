import { requireAuth } from "@/server/auth/require-auth";
import { rawJson, route } from "@/server/http";
import { tpsIdParam } from "@/server/tps/admin-http";
import { rotateStationQr } from "@/server/tps/station-qr";

export const dynamic = "force-dynamic";

/** POST /api/v1/admin/tps/{tpsID}/qr/rotate: the old QR stops working with this response. */
export const POST = route<{ tpsID: string }>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  return rawJson(await rotateStationQr(tpsIdParam(params.tpsID, "ID TPS tidak valid."), me.accountId, requestId));
});
