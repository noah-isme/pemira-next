import { requireAuth } from "@/server/auth/require-auth";
import { ok, route } from "@/server/http";
import { setBlacklisted } from "@/server/roll/admin";
import { blacklistReason, idParam } from "@/server/roll/http";

export const dynamic = "force-dynamic";

/** POST /api/v1/admin/elections/{electionID}/voters/{voterID}/blacklist {reason?} */
export const POST = route<{ electionID: string; voterID: string }>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  const electionId = idParam(params.electionID);
  const enrolmentId = idParam(params.voterID);
  await setBlacklisted(electionId, enrolmentId, true, await blacklistReason(req), { accountId: me.accountId, sessionId: me.sessionId, requestId });
  return ok({ message: "Akun pemilih berhasil di-blacklist" });
});
