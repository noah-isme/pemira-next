import { requireAuth } from "@/server/auth/require-auth";
import { badRequest, ok, route } from "@/server/http";
import { idParam } from "@/server/roll/http";
import { lookupVoter } from "@/server/roll/queries";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/elections/{electionID}/voters/lookup?nim= */
export const GET = route<{ electionID: string }>(async (req, { params }) => {
  await requireAuth(req, "admin");
  const electionId = idParam(params.electionID);
  const nim = (new URL(req.url).searchParams.get("nim") ?? "").replaceAll("\u0000", "").trim();
  if (!nim) throw badRequest("VALIDATION_ERROR", "parameter nim wajib diisi");
  return ok(await lookupVoter(electionId, nim));
});
