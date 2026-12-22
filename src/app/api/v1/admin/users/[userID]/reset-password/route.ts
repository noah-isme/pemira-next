import { requireAuth } from "@/server/auth/require-auth";
import { ok, route } from "@/server/http";
import { resetPassword } from "@/server/adminuser";
import { userId } from "@/server/adminuser/http";
import { readBody, str } from "@/server/election/admin-http";

export const dynamic = "force-dynamic";

/** POST /api/v1/admin/users/{userID}/reset-password (staff accounts only). */
export const POST = route<{ userID: string }>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  const id = userId(params.userID);
  const password = str(await readBody(req), "new_password") ?? "";
  await resetPassword(id, password, { accountId: me.accountId, sessionId: me.sessionId, requestId });
  return ok({ success: true });
});
