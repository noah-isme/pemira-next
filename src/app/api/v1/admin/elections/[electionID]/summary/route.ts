import { requireAuth } from "@/server/auth/require-auth";
import { rawJson, route } from "@/server/http";
import { getSummary } from "@/server/election/admin";
import { electionIdParam } from "@/server/election/http";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/elections/{electionID}/summary: head counts and turnout, nothing per candidate. */
export const GET = route<{ electionID: string }>(async (req, { params }) => {
  await requireAuth(req, "admin");
  return rawJson(await getSummary(electionIdParam(params.electionID)));
});
