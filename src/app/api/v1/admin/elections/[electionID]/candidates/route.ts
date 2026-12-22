import { requireAuth } from "@/server/auth/require-auth";
import { createCandidate, listCandidates } from "@/server/candidate/admin";
import { mapAdminErrors, readCandidateBody, requireCreateFields, statusFilter } from "@/server/candidate/admin-http";
import { idParam } from "@/server/candidate/http";
import { rawJson, route } from "@/server/http";
import { parsePositiveIntQuery } from "@/server/params";

// Port of pemira-api/internal/candidate/admin_http_handler.go List and Create.
export const dynamic = "force-dynamic";

export const GET = route<{ electionID: string }>(async (req, { params }) => {
  await requireAuth(req, "admin");
  const electionId = idParam(params.electionID, "electionID");
  const url = new URL(req.url);
  return rawJson(
    await listCandidates(electionId, {
      search: url.searchParams.get("search") || undefined,
      status: statusFilter(url.searchParams.get("status")),
      page: parsePositiveIntQuery(url, "page", 1),
      limit: parsePositiveIntQuery(url, "limit", 20),
    }),
  );
});

export const POST = route<{ electionID: string }>(async (req, { params }) => {
  const me = await requireAuth(req, "admin");
  const electionId = idParam(params.electionID, "electionID");
  const input = requireCreateFields(await readCandidateBody(req));
  return rawJson(await mapAdminErrors(() => createCandidate(electionId, input, me.accountId)), 201);
});
