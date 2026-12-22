import { requireAuth } from "@/server/auth/require-auth";
import { rawJson, route } from "@/server/http";
import { tpsIdParam } from "@/server/tps/admin-http";
import { printStationQr } from "@/server/tps/station-qr";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/tps/{tpsID}/qr/print: the only response with the secret; audited on every call. */
export const GET = route<{ tpsID: string }>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  return rawJson(await printStationQr(tpsIdParam(params.tpsID, "ID TPS tidak valid."), me.accountId, requestId));
});
