import { requireAuth } from "@/server/auth/require-auth";
import { unpublishCandidate } from "@/server/candidate/admin";
import { mapAdminErrors } from "@/server/candidate/admin-http";
import { idParam } from "@/server/candidate/http";
import { rawJson, route } from "@/server/http";

// Port of pemira-api/internal/candidate/admin_http_handler.go Unpublish.
export const dynamic = "force-dynamic";

export const POST = route<{ electionID: string; candidateID: string }>(async (req, { params }) => {
  const me = await requireAuth(req, "admin");
  const electionId = idParam(params.electionID, "electionID");
  const candidateId = idParam(params.candidateID, "candidateID");
  return rawJson(await mapAdminErrors(() => unpublishCandidate(electionId, candidateId, me.accountId)));
});
