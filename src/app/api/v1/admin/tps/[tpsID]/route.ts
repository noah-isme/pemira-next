import { requireAuth } from "@/server/auth/require-auth";
import { noContent, rawJson, route } from "@/server/http";
import { readBody } from "@/server/election/admin-http";
import { deleteStation, getStation, updateStation } from "@/server/tps/admin";
import { stationInput, tpsIdParam } from "@/server/tps/admin-http";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/tps/{tpsID} */
export const GET = route<{ tpsID: string }>(async (req, { params }) => {
  await requireAuth(req, "admin");
  return rawJson(await getStation(tpsIdParam(params.tpsID)));
});

/** PUT /api/v1/admin/tps/{tpsID} (partial). */
export const PUT = route<{ tpsID: string }>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  const id = tpsIdParam(params.tpsID);
  return rawJson(await updateStation(id, stationInput(await readBody(req)), { accountId: me.accountId, requestId }));
});

/** DELETE /api/v1/admin/tps/{tpsID}: 409 TPS_LOCKED once voting has opened or anything refers to the station. */
export const DELETE = route<{ tpsID: string }>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  await deleteStation(tpsIdParam(params.tpsID), { accountId: me.accountId, requestId });
  return noContent();
});
