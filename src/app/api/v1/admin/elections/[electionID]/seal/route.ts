import { requireAuth } from "@/server/auth/require-auth";
import { electionIdParam } from "@/server/election/http";
import { ok, route } from "@/server/http";
import { getSealStatus } from "@/server/results";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/elections/{electionID}/seal: the state of the seal and its alert. Reads only; never seals. */
export const GET = route<{ electionID: string }>(async (req, { params }) => {
  await requireAuth(req, "admin");
  return ok(await getSealStatus(electionIdParam(params.electionID)));
});
