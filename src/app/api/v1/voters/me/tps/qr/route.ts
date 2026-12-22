import { requireAuth } from "@/server/auth/require-auth";
import { mapElectionErrors } from "@/server/election/http";
import { ok, route } from "@/server/http";
import { requireVoterId } from "@/server/voter/http";
import { issueVoterQr } from "@/server/voting/voter-qr";

export const dynamic = "force-dynamic";

/** GET /api/v1/voters/me/tps/qr: a fresh payload for the operator's scanner, valid for 120 s. */
export const GET = route(async (req) => {
  const voterId = requireVoterId(await requireAuth(req), "Akses ditolak. Hanya untuk pemilih.");
  return ok(await mapElectionErrors(() => issueVoterQr(voterId)));
});
