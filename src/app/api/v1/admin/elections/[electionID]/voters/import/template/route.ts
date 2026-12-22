import { requireAuth } from "@/server/auth/require-auth";
import { route } from "@/server/http";
import { idParam } from "@/server/roll/http";
import { templateCsv } from "@/server/roll/import-file";

export const dynamic = "force-dynamic";

/** GET .../voters/import/template: the empty CSV template. */
export const GET = route<{ electionID: string }>(async (req, { params }) => {
  await requireAuth(req, "admin");
  idParam(params.electionID);
  return new Response(templateCsv(), {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="template-dpt.csv"' },
  });
});
