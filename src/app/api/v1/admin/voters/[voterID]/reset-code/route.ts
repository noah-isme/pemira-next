import { issueVoterCode } from "@/server/auth/account-codes";
import { requireAuth } from "@/server/auth/require-auth";
import { badRequest, ok, route } from "@/server/http";
import { parsePositiveId } from "@/server/params";

export const dynamic = "force-dynamic";

/** POST /api/v1/admin/voters/{voterID}/reset-code: one code for one voter; no later request returns it (DEV-A11). */
export const POST = route<{ voterID: string }>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  const voterId = parsePositiveId(params.voterID);
  if (voterId === null) throw badRequest("VALIDATION_ERROR", "voterID tidak valid.");
  const issued = await issueVoterCode(voterId, { accountId: me.accountId, requestId });
  return ok(
    { voter_id: voterId, identifier: issued.identifier, name: issued.name, purpose: issued.purpose, code: issued.code, expires_at: issued.expiresAt },
    201,
  );
});
