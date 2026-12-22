import { requireAuth } from "@/server/auth/require-auth";
import { ok, route } from "@/server/http";
import { getActivity } from "@/server/tps/admin";
import { electionTpsParams } from "@/server/tps/admin-http";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/elections/{electionID}/tps/{tpsID}/activity */
export const GET = route<{ electionID: string; tpsID: string }>(async (req, { params }) => {
  await requireAuth(req, "admin");
  const { electionId, tpsId } = electionTpsParams(params);
  return ok(await getActivity(tpsId, electionId));
});
