import { requireAuth } from "@/server/auth/require-auth";
import { readBody, str } from "@/server/election/admin-http";
import { ok, route } from "@/server/http";
import { idParam } from "@/server/roll/http";
import { assertContentHash, assertUploadPath, commitImport } from "@/server/roll/import";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** POST .../voters/import/commit `{path, content_hash}`: imports the previewed file, all good rows or nothing, and deletes it. */
export const POST = route<{ electionID: string }>(
  async (req, { params, requestId }) => {
    const me = await requireAuth(req, "admin");
    const electionId = idParam(params.electionID);
    const body = await readBody(req);
    const path = assertUploadPath(electionId, str(body, "path"));
    const hash = assertContentHash(str(body, "content_hash"));
    return ok(await commitImport(electionId, path, hash, { accountId: me.accountId, sessionId: me.sessionId, requestId }));
  },
  { audit5xx: "roll.import" },
);
