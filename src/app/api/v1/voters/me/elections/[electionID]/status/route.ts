import { requireAuth } from "@/server/auth/require-auth";
import { badRequest, notFound, ok, route } from "@/server/http";
import { parsePositiveId } from "@/server/params";
import { getVoterElectionStatus } from "@/server/voter/election-status";
import { requireVoterId } from "@/server/voter/http";

export const dynamic = "force-dynamic";

/** GET /api/v1/voters/me/elections/{electionID}/status */
export const GET = route<{ electionID: string }>(async (req, { params }) => {
  const voterId = requireVoterId(await requireAuth(req), "Akses tidak diizinkan");
  const electionId = parsePositiveId(params.electionID);
  if (electionId === null) throw badRequest("VALIDATION_ERROR", "ID tidak valid");
  const status = await getVoterElectionStatus(electionId, voterId);
  if (!status) throw notFound("NOT_FOUND", "Belum terdaftar di pemilu ini");
  return ok(status);
});
