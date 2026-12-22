import { requireAuth } from "@/server/auth/require-auth";
import { route } from "@/server/http";
import { voterParams } from "@/server/roll/http";
import { readSignature } from "@/server/roll/queries";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/elections/{electionID}/voters/{voterID}/signature: the voter's signature image, from the private bucket. */
export const GET = route<{ electionID: string; voterID: string }>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  const { electionId, enrolmentId } = voterParams(params);
  const image = await readSignature(electionId, enrolmentId, { accountId: me.accountId, sessionId: me.sessionId, requestId });
  return new Response(image, { headers: { "Content-Type": "image/png", "X-Content-Type-Options": "nosniff" } });
});
