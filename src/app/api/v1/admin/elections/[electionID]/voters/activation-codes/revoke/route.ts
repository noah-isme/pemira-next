import { requireAuth } from "@/server/auth/require-auth";
import { readBody } from "@/server/election/admin-http";
import { ok, route } from "@/server/http";
import { revokeActivationCodes } from "@/server/roll/activation";
import { idParam, revokeInput } from "@/server/roll/http";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST .../voters/activation-codes/revoke `{batch_id | filter, confirm_count?}`: without `confirm_count` it answers
 * how many live codes there are and changes nothing; with it, revokes them if the number is still right (else 409).
 */
export const POST = route<{ electionID: string }>(
  async (req, { params, requestId }) => {
    const me = await requireAuth(req, "admin");
    const electionId = idParam(params.electionID);
    const { target, confirmed } = revokeInput(await readBody(req));
    return ok(await revokeActivationCodes(electionId, target, confirmed, { accountId: me.accountId, sessionId: me.sessionId, requestId }));
  },
  { audit5xx: "account.code.revoke" },
);
