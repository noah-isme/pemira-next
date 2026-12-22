import { requireAuth } from "@/server/auth/require-auth";
import { rawJson, route } from "@/server/http";
import { readBody } from "@/server/election/admin-http";
import { assertStation, createOperator, listOperators } from "@/server/tps/admin";
import { operatorInput, tpsIdParam } from "@/server/tps/admin-http";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/tps/{tpsID}/operators */
export const GET = route<{ tpsID: string }>(async (req, { params }) => {
  await requireAuth(req, "admin");
  const id = tpsIdParam(params.tpsID);
  await assertStation(id);
  return rawJson(await listOperators(id, { activeOnly: false }));
});

/** POST /api/v1/admin/tps/{tpsID}/operators */
export const POST = route<{ tpsID: string }>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  const id = tpsIdParam(params.tpsID);
  const input = operatorInput(await readBody(req));
  await assertStation(id);
  return rawJson(await createOperator(id, input, { accountId: me.accountId, requestId }), 201);
});
