import { requireAuth } from "@/server/auth/require-auth";
import { readBody } from "@/server/election/admin-http";
import { ok, route } from "@/server/http";
import { countActivationCodes, issueActivationCodes, listBatches } from "@/server/roll/activation";
import { idParam, issueInput } from "@/server/roll/http";
import { batchResponse } from "@/server/roll/activation-response";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Params = { electionID: string };

/** GET .../voters/activation-codes: the issuance batches, without codes. */
export const GET = route<Params>(async (req, { params }) => {
  await requireAuth(req, "admin");
  return ok({ items: await listBatches(idParam(params.electionID)) });
});

/**
 * POST .../voters/activation-codes `{filter?, count_only?}`: one code per unactivated voter without a live one. No
 * later request returns them. With `count_only` it answers how many there would be and issues nothing.
 */
export const POST = route<Params>(
  async (req, { params, requestId }) => {
    const me = await requireAuth(req, "admin");
    const electionId = idParam(params.electionID);
    const { filter, countOnly } = issueInput(await readBody(req));
    if (countOnly) return ok(await countActivationCodes(electionId, filter));
    return batchResponse(await issueActivationCodes(electionId, filter, { accountId: me.accountId, sessionId: me.sessionId, requestId }));
  },
  { audit5xx: "account.code.issue" },
);
