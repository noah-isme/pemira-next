import { requireAuth } from "@/server/auth/require-auth";
import { noContent, route } from "@/server/http";
import { deleteOperator } from "@/server/tps/admin";
import { tpsIdParam, userIdParam } from "@/server/tps/admin-http";

export const dynamic = "force-dynamic";

/** DELETE /api/v1/admin/tps/{tpsID}/operators/{userID} */
export const DELETE = route<{ tpsID: string; userID: string }>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  await deleteOperator(tpsIdParam(params.tpsID), userIdParam(params.userID), { accountId: me.accountId, requestId });
  return noContent();
});
