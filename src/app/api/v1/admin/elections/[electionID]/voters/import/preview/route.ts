import { requireAuth } from "@/server/auth/require-auth";
import { readBody, str } from "@/server/election/admin-http";
import { ok, route } from "@/server/http";
import { idParam } from "@/server/roll/http";
import { assertUploadPath, previewImport } from "@/server/roll/import";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** POST .../voters/import/preview `{path}`: what a commit would do, and the content hash it needs. Writes nothing. */
export const POST = route<{ electionID: string }>(
  async (req, { params }) => {
    await requireAuth(req, "admin");
    const electionId = idParam(params.electionID);
    return ok(await previewImport(electionId, assertUploadPath(electionId, str(await readBody(req), "path"))));
  },
  { audit5xx: "roll.import_preview" },
);
