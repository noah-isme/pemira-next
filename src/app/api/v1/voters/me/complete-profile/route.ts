import { requireAuth } from "@/server/auth/require-auth";
import { ok, route } from "@/server/http";
import { parsePositiveId } from "@/server/params";
import { voterNotFound } from "@/server/voter/http";
import { getCompleteProfile } from "@/server/voter/profile";

export const dynamic = "force-dynamic";

/** GET /api/v1/voters/me/complete-profile?election_id=: an account without a voter is 404, as in Go. */
export const GET = route(async (req) => {
  const me = await requireAuth(req);
  const electionId = parsePositiveId(new URL(req.url).searchParams.get("election_id") ?? undefined);
  const profile = me.voterId === null ? null : await getCompleteProfile(me.voterId, me.accountId, electionId);
  if (!profile) throw voterNotFound();
  return ok(profile);
});
