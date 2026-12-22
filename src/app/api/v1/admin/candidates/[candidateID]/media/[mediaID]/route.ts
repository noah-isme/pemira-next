import { requireAuth } from "@/server/auth/require-auth";
import { deleteMedia, getMediaFile } from "@/server/candidate/admin";
import { fileResponse, mapAdminErrors } from "@/server/candidate/admin-http";
import { idParam } from "@/server/candidate/http";
import { noContent, route } from "@/server/http";

// Port of pemira-api/internal/candidate/admin_http_handler.go GetMedia and DeleteMedia.
export const dynamic = "force-dynamic";

type Params = { candidateID: string; mediaID: string };

export const GET = route<Params>(async (req, { params }) => {
  await requireAuth(req, "admin");
  const candidateId = idParam(params.candidateID, "candidateID");
  return fileResponse(await mapAdminErrors(() => getMediaFile(candidateId, params.mediaID)));
});

export const DELETE = route<Params>(async (req, { params }) => {
  const me = await requireAuth(req, "admin");
  const candidateId = idParam(params.candidateID, "candidateID");
  await mapAdminErrors(() => deleteMedia(candidateId, { id: params.mediaID }, me.accountId));
  return noContent();
});
