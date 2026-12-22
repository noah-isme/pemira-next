import { requireAuth } from "@/server/auth/require-auth";
import { rawJson, route } from "@/server/http";
import { getAdminRow, toModeSettings, updateModeSettings } from "@/server/election/admin";
import { asObject, bool, int, readBody, str } from "@/server/election/admin-http";
import { electionIdParam } from "@/server/election/http";

export const dynamic = "force-dynamic";
type P = { electionID: string };

/** GET /api/v1/admin/elections/{electionID}/settings/mode */
export const GET = route<P>(async (req, { params }) => {
  await requireAuth(req, "admin");
  return rawJson(toModeSettings(await getAdminRow(electionIdParam(params.electionID))));
});

/** PUT /api/v1/admin/elections/{electionID}/settings/mode: unset fields keep their value. */
export const PUT = route<P>(async (req, { params }) => {
  await requireAuth(req, "admin");
  const id = electionIdParam(params.electionID);
  const body = await readBody(req);
  const online = asObject(body.online_settings);
  const tps = asObject(body.tps_settings);
  const e = await updateModeSettings(id, {
    online_enabled: bool(body, "online_enabled"),
    tps_enabled: bool(body, "tps_enabled"),
    login_url: str(online, "login_url"),
    max_sessions_per_voter: int(online, "max_sessions_per_voter"),
    require_checkin: bool(tps, "require_checkin"),
    max_tps: int(tps, "max_tps"),
  });
  return rawJson({ success: true, data: toModeSettings(e) });
});
