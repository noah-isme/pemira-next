import { requireAuth } from "@/server/auth/require-auth";
import { rawJson, route, unprocessable } from "@/server/http";
import { readBody, int } from "@/server/election/admin-http";
import { parsePositiveIntQuery } from "@/server/params";
import { createStation, listStations } from "@/server/tps/admin";
import { stationInput } from "@/server/tps/admin-http";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/tps?election_id= (election 1 when absent, as Go). */
export const GET = route(async (req) => {
  await requireAuth(req, "admin");
  return rawJson({ items: await listStations(parsePositiveIntQuery(new URL(req.url), "election_id", 1)) });
});

/** POST /api/v1/admin/tps */
export const POST = route(async (req, { requestId }) => {
  const me = await requireAuth(req, "admin");
  const body = await readBody(req);
  const input = stationInput(body);
  if (!input.code || !input.name || !input.location) throw unprocessable("VALIDATION_ERROR", "code, name, dan location wajib diisi.");
  const electionId = int(body, "election_id");
  return rawJson(await createStation(electionId !== null && electionId > 0 ? electionId : 1, input, { accountId: me.accountId, requestId }), 201);
});
