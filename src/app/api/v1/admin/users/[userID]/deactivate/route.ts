import { requireAuth } from "@/server/auth/require-auth";
import { ok, route } from "@/server/http";
import { setActive } from "@/server/adminuser";
import { userId } from "@/server/adminuser/http";

export const dynamic = "force-dynamic";

/** POST /api/v1/admin/users/{userID}/deactivate */
export const POST = route<{ userID: string }>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  return ok(await setActive(userId(params.userID), false, { accountId: me.accountId, sessionId: me.sessionId, requestId }));
});
