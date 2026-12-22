import { requireAuth } from "@/server/auth/require-auth";
import { mapElectionErrors } from "@/server/election/http";
import { ok, route } from "@/server/http";
import { getAssignments } from "@/server/tps/panel";

export const dynamic = "force-dynamic";

/** GET /api/v1/tps-panel/assignments: the stations this account may open in the panel. */
export const GET = route(async (req) => {
  const me = await requireAuth(req, "tpsOperator");
  return ok({ items: await mapElectionErrors(() => getAssignments(me)) });
});
