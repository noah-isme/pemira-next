import { requireAuth } from "@/server/auth/require-auth";
import { ok, route } from "@/server/http";
import { readBody } from "@/server/election/admin-http";
import { assertStation, createOperator, listOperators } from "@/server/tps/admin";
import { electionTpsParams, operatorInput, toOperatorInfo } from "@/server/tps/admin-http";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/elections/{electionID}/tps/{tpsID}/operators (active accounts, as Go). */
export const GET = route<{ electionID: string; tpsID: string }>(async (req, { params }) => {
  await requireAuth(req, "admin");
  const { electionId, tpsId } = electionTpsParams(params);
  await assertStation(tpsId, electionId);
  const items = (await listOperators(tpsId, { activeOnly: true })).map((o) => toOperatorInfo(o, tpsId));
  return ok({ items: items.length > 0 ? items : null });
});

/** POST /api/v1/admin/elections/{electionID}/tps/{tpsID}/operators */
export const POST = route<{ electionID: string; tpsID: string }>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  const { electionId, tpsId } = electionTpsParams(params);
  const input = operatorInput(await readBody(req));
  await assertStation(tpsId, electionId);
  return ok(toOperatorInfo(await createOperator(tpsId, input, { accountId: me.accountId, requestId }), tpsId), 201);
});
