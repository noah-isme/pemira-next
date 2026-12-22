import { requireAuth } from "@/server/auth/require-auth";
import { deleteMedia, getProfileFile, saveMedia } from "@/server/candidate/admin";
import { fileResponse, mapAdminErrors, readUploadFile, readUploadForm } from "@/server/candidate/admin-http";
import { idParam } from "@/server/candidate/http";
import { noContent, rawJson, route } from "@/server/http";
import { storage } from "@/server/storage";

// Port of pemira-api/internal/candidate/admin_http_handler.go UploadProfileMedia, GetProfileMedia and
// DeleteProfileMedia. The photo is read from the media bucket by its stored path, never fetched by URL.
export const dynamic = "force-dynamic";

type Params = { candidateID: string };

export const GET = route<Params>(async (req, { params }) => {
  await requireAuth(req, "admin");
  const candidateId = idParam(params.candidateID, "candidateID");
  return fileResponse(await mapAdminErrors(() => getProfileFile(candidateId)));
});

export const POST = route<Params>(async (req, { params }) => {
  const me = await requireAuth(req, "admin");
  const candidateId = idParam(params.candidateID, "candidateID");
  const file = await readUploadFile(await readUploadForm(req), "profile");
  const saved = await mapAdminErrors(() => saveMedia(candidateId, { slot: "profile", ...file }, me.accountId));
  return rawJson({ id: saved.id, url: storage().publicUrl("media", saved.path), slot: saved.slot, content_type: saved.content_type, size: saved.size });
});

export const DELETE = route<Params>(async (req, { params }) => {
  const me = await requireAuth(req, "admin");
  const candidateId = idParam(params.candidateID, "candidateID");
  await mapAdminErrors(() => deleteMedia(candidateId, "profile", me.accountId));
  return noContent();
});
