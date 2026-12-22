import { requireAuth, sessionRevoked } from "@/server/auth/require-auth";
import { loadAuthUser } from "@/server/auth/user";
import { rawJson, route } from "@/server/http";

// Port of `GET /auth/me` (pemira-api/internal/auth/service_auth.go GetCurrentUser): the sign-in response's user
// without `lecturer_id` and `staff_id`, which Go leaves out here.
export const dynamic = "force-dynamic";

export const GET = route(async (req) => {
  const { accountId } = await requireAuth(req);
  const user = await loadAuthUser(null, accountId);
  if (!user) throw sessionRevoked(); // deleted between the two queries
  const { id, username, role, voter_id, tps_id, profile } = user;
  return rawJson({ id, username, role, voter_id, tps_id, profile });
});
