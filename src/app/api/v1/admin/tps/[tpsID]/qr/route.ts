import { requireAuth } from "@/server/auth/require-auth";
import { rawJson, route } from "@/server/http";
import { tpsIdParam } from "@/server/tps/admin-http";
import { getStationQr } from "@/server/tps/station-qr";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/tps/{tpsID}/qr: metadata, never the secret. */
export const GET = route<{ tpsID: string }>(async (req, { params }) => {
  await requireAuth(req, "admin");
  return rawJson(await getStationQr(tpsIdParam(params.tpsID, "ID TPS tidak valid.")));
});
