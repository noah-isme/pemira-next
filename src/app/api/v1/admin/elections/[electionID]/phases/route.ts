import { requireAuth } from "@/server/auth/require-auth";
import { rawJson, route } from "@/server/http";
import { getAdminRow, toPhases, updateColumns } from "@/server/election/admin";
import { phaseColumns, readBody } from "@/server/election/admin-http";
import { electionIdParam } from "@/server/election/http";

export const dynamic = "force-dynamic";
type P = { electionID: string };

/** GET /api/v1/admin/elections/{electionID}/phases */
export const GET = route<P>(async (req, { params }) => {
  await requireAuth(req, "admin");
  return rawJson(toPhases(await getAdminRow(electionIdParam(params.electionID))));
});

/** PUT /api/v1/admin/elections/{electionID}/phases: all six phases. A sealed voting window: 409 (DEV-E3). */
export const PUT = route<P>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  const id = electionIdParam(params.electionID);
  const set = phaseColumns(await readBody(req));
  return rawJson({ success: true, data: toPhases(await updateColumns(id, set, { accountId: me.accountId, requestId })) });
});
