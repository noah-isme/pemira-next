import { requireAuth } from "@/server/auth/require-auth";
import { noContent, ok, route } from "@/server/http";
import { deleteUser, getUser, updateUser } from "@/server/adminuser";
import { updateInput, userId } from "@/server/adminuser/http";
import { readBody } from "@/server/election/admin-http";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/users/{userID} */
export const GET = route<{ userID: string }>(async (req, { params }) => {
  await requireAuth(req, "admin");
  return ok(await getUser(userId(params.userID)));
});

/** PATCH /api/v1/admin/users/{userID} */
export const PATCH = route<{ userID: string }>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  const id = userId(params.userID);
  return ok(await updateUser(id, updateInput(await readBody(req)), { accountId: me.accountId, sessionId: me.sessionId, requestId }));
});

/** DELETE /api/v1/admin/users/{userID} */
export const DELETE = route<{ userID: string }>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  await deleteUser(userId(params.userID), { accountId: me.accountId, sessionId: me.sessionId, requestId });
  return noContent();
});
