import { requireAuth } from "@/server/auth/require-auth";
import { electionIdParam, mapElectionErrors } from "@/server/election/http";
import { getMeHistory } from "@/server/election/me";
import { forbidden, rawJson, route } from "@/server/http";

export const dynamic = "force-dynamic";

/** GET /api/v1/elections/{electionID}/me/history (Go answers 500 for an account without a voter; here 403). */
export const GET = route<{ electionID: string }>(async (req, { params }) => {
  const me = await requireAuth(req);
  const electionId = electionIdParam(params.electionID);
  const { voterId } = me;
  if (voterId === null) throw forbidden("VOTER_MAPPING_MISSING", "Akun ini belum terhubung dengan data pemilih.");
  return rawJson(await mapElectionErrors(() => getMeHistory(voterId, me.accountId, electionId)));
});
