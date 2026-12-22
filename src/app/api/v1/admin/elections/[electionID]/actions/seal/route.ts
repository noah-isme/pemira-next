import { requireAuth } from "@/server/auth/require-auth";
import { electionIdParam } from "@/server/election/http";
import { conflict, rawJson, route } from "@/server/http";
import { toSealAnswer } from "@/server/results";
import { sealByAdmin } from "@/server/results/seal";

export const dynamic = "force-dynamic";

/** POST /api/v1/admin/elections/{electionID}/actions/seal: seals now, after voting has ended. Repeating it is harmless. */
export const POST = route<{ electionID: string }>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  const id = electionIdParam(params.electionID);
  const seal = await sealByAdmin(id, { accountId: me.accountId, requestId });
  const answer = toSealAnswer(seal);
  if (seal.state === "failed") throw conflict("SEAL_FAILED", answer.message!, { code: seal.problem });
  return rawJson({ success: true, data: { id, seal: answer } });
});
