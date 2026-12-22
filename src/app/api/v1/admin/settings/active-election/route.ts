import { requireAuth } from "@/server/auth/require-auth";
import { rawJson, route, unprocessable } from "@/server/http";
import { int, readBody } from "@/server/election/admin-http";
import { getActiveElectionId, setActiveElectionId } from "@/server/settings";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/settings/active-election */
export const GET = route(async (req) => {
  await requireAuth(req, "admin");
  return rawJson({ active_election_id: await getActiveElectionId() });
});

/** PUT /api/v1/admin/settings/active-election */
export const PUT = route(async (req) => {
  const me = await requireAuth(req, "admin");
  const id = int(await readBody(req), "election_id") ?? 0;
  if (id <= 0) throw unprocessable("VALIDATION_ERROR", "election_id harus lebih dari 0.");
  await setActiveElectionId(id, me.accountId);
  return rawJson({ success: true, message: "Active election berhasil diupdate", active_election_id: id });
});
