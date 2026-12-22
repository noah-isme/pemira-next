import { requireAuth } from "@/server/auth/require-auth";
import { mapElectionErrors } from "@/server/election/http";
import { ok, route } from "@/server/http";
import { requireVoterId } from "@/server/voter/http";
import { rotateVoterQr } from "@/server/voting/voter-qr";

export const dynamic = "force-dynamic";

/** POST /api/v1/voters/me/tps/qr/rotate: refuse every payload issued so far. */
export const POST = route(async (req) => {
  const voterId = requireVoterId(await requireAuth(req), "Akses ditolak. Hanya untuk pemilih.");
  return ok(await mapElectionErrors(() => rotateVoterQr(voterId)));
});
