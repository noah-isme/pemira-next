import { requireAuth } from "@/server/auth/require-auth";
import { ok, route } from "@/server/http";
import { getActivity } from "@/server/tps/admin";
import { tpsIdParam } from "@/server/tps/admin-http";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/tps/{tpsID}/activity */
export const GET = route<{ tpsID: string }>(async (req, { params }) => {
  await requireAuth(req, "admin");
  return ok(await getActivity(tpsIdParam(params.tpsID)));
});
