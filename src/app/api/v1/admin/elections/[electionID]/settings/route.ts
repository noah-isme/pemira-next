import { requireAuth } from "@/server/auth/require-auth";
import { rawJson, route } from "@/server/http";
import { getAdminRow, toGeneralInfo, toModeSettings, toPhases } from "@/server/election/admin";
import { getBranding } from "@/server/election/branding";
import { electionIdParam } from "@/server/election/http";
import { applyLazyStatus, getElectionRow } from "@/server/election/public";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/elections/{electionID}/settings: everything the settings page shows. */
export const GET = route<{ electionID: string }>(async (req, { params }) => {
  await requireAuth(req, "admin");
  const id = electionIdParam(params.electionID);
  // The page decides by the status whether to offer opening or closing, so an opening or end that is due comes first.
  const due = await getElectionRow(id);
  if (due) await applyLazyStatus(due);
  const e = await getAdminRow(id);
  return rawJson({ election: toGeneralInfo(e), phases: toPhases(e), mode_settings: toModeSettings(e), branding: await getBranding(e.id) });
});
