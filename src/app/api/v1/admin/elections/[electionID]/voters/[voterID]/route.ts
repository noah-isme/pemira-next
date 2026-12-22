import { requireAuth } from "@/server/auth/require-auth";
import { readBody } from "@/server/election/admin-http";
import { notFound, ok, rawJson, route } from "@/server/http";
import { deleteVoter, editVoter } from "@/server/roll/admin";
import { idParam, patchInput, putInput, voterParams } from "@/server/roll/http";
import { getVoter } from "@/server/roll/queries";

export const dynamic = "force-dynamic";

/** `voterID` is the enrolment, `election_voters.id`. */
type Params = { electionID: string; voterID: string };

/** GET /api/v1/admin/elections/{electionID}/voters/{voterID} */
export const GET = route<Params>(async (req, { params }) => {
  await requireAuth(req, "admin");
  const { electionId, enrolmentId } = voterParams(params);
  return rawJson(await getVoter(electionId, enrolmentId));
});

/** PUT /api/v1/admin/elections/{electionID}/voters/{voterID} */
export const PUT = route<Params>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  const { electionId, enrolmentId } = voterParams(params);
  const edit = putInput(await readBody(req));
  if (!(await editVoter(electionId, enrolmentId, edit, { accountId: me.accountId, sessionId: me.sessionId, requestId }))) {
    throw notFound("VOTER_NOT_FOUND", "Pemilih tidak ditemukan.");
  }
  return rawJson(await getVoter(electionId, enrolmentId));
});

/** PATCH /api/v1/admin/elections/{electionID}/voters/{voterID} */
export const PATCH = route<Params>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  const electionId = idParam(params.electionID);
  const enrolmentId = idParam(params.voterID);
  const updated = await editVoter(electionId, enrolmentId, patchInput(await readBody(req)), { accountId: me.accountId, sessionId: me.sessionId, requestId });
  if (!updated) throw notFound("NOT_FOUND", "Data pemilih tidak ditemukan");
  return ok(updated);
});

/** DELETE /api/v1/admin/elections/{electionID}/voters/{voterID}: refused once the voter voted or voting opened. */
export const DELETE = route<Params>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  const { electionId, enrolmentId } = voterParams(params);
  await deleteVoter(electionId, enrolmentId, { accountId: me.accountId, sessionId: me.sessionId, requestId });
  return rawJson({ message: "Pemilih berhasil dihapus" });
});
