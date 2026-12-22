import { requireAuth } from "@/server/auth/require-auth";
import { rawJson, route } from "@/server/http";
import { getBranding } from "@/server/election/branding";
import { electionIdParam } from "@/server/election/http";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/elections/{electionID}/branding */
export const GET = route<{ electionID: string }>(async (req, { params }) => {
  await requireAuth(req, "admin");
  return rawJson(await getBranding(electionIdParam(params.electionID)));
});
