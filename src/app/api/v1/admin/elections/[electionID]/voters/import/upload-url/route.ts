import { requireAuth } from "@/server/auth/require-auth";
import { ok, route } from "@/server/http";
import { idParam } from "@/server/roll/http";
import { createUpload } from "@/server/roll/import";

export const dynamic = "force-dynamic";

/** POST .../voters/import/upload-url: a signed URL the browser PUTs one roll CSV to, as `text/csv` (docs/import-format.md). */
export const POST = route<{ electionID: string }>(async (req, { params }) => {
  await requireAuth(req, "admin");
  return ok(await createUpload(idParam(params.electionID)), 201);
});
