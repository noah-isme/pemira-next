import { requireAuth } from "@/server/auth/require-auth";
import { rawJson, route } from "@/server/http";
import { getAdminRow, toGeneralInfo, toModeSettings, toPhases } from "@/server/election/admin";
import { getBranding } from "@/server/election/branding";
import { electionIdParam } from "@/server/election/http";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/elections/{electionID}/settings: everything the settings page shows. */
export const GET = route<{ electionID: string }>(async (req, { params }) => {
  await requireAuth(req, "admin");
  const e = await getAdminRow(electionIdParam(params.electionID));
  return rawJson({ election: toGeneralInfo(e), phases: toPhases(e), mode_settings: toModeSettings(e), branding: await getBranding(e.id) });
});
