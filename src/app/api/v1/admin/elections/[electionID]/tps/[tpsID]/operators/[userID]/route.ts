import { requireAuth } from "@/server/auth/require-auth";
import { ok, route } from "@/server/http";
import { assertStation, deleteOperator } from "@/server/tps/admin";
import { electionTpsParams, userIdParam } from "@/server/tps/admin-http";

export const dynamic = "force-dynamic";

/** DELETE /api/v1/admin/elections/{electionID}/tps/{tpsID}/operators/{userID} */
export const DELETE = route<{ electionID: string; tpsID: string; userID: string }>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  const { electionId, tpsId } = electionTpsParams(params);
  const userId = userIdParam(params.userID);
  await assertStation(tpsId, electionId);
  await deleteOperator(tpsId, userId, { accountId: me.accountId, requestId });
  return ok({ user_id: userId });
});
