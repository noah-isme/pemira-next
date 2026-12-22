import { requireAuth } from "@/server/auth/require-auth";
import { deleteCandidate, getCandidate, updateCandidate } from "@/server/candidate/admin";
import { mapAdminErrors, readCandidateBody, requireUpdateStatus } from "@/server/candidate/admin-http";
import { idParam } from "@/server/candidate/http";
import { ok, rawJson, route } from "@/server/http";

// Port of pemira-api/internal/candidate/admin_http_handler.go Detail, Update and Delete.
export const dynamic = "force-dynamic";

type Params = { electionID: string; candidateID: string };
const ids = (p: Params) => [idParam(p.electionID, "electionID"), idParam(p.candidateID, "candidateID")] as const;

export const GET = route<Params>(async (req, { params }) => {
  await requireAuth(req, "admin");
  const [electionId, candidateId] = ids(params);
  return rawJson(await mapAdminErrors(() => getCandidate(electionId, candidateId)));
});

export const PUT = route<Params>(async (req, { params }) => {
  const me = await requireAuth(req, "admin");
  const [electionId, candidateId] = ids(params);
  const input = requireUpdateStatus(await readCandidateBody(req));
  return rawJson(await mapAdminErrors(() => updateCandidate(electionId, candidateId, input, me.accountId)));
});

export const DELETE = route<Params>(async (req, { params }) => {
  const me = await requireAuth(req, "admin");
  const [electionId, candidateId] = ids(params);
  await mapAdminErrors(() => deleteCandidate(electionId, candidateId, me.accountId));
  return ok({ message: "Kandidat berhasil dihapus (soft delete)" });
});
