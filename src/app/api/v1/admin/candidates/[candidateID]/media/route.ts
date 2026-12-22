import { requireAuth } from "@/server/auth/require-auth";
import { saveMedia } from "@/server/candidate/admin";
import { mapAdminErrors, readUploadFile, readUploadForm } from "@/server/candidate/admin-http";
import { idParam } from "@/server/candidate/http";
import { parseSlot, type MediaSlot } from "@/server/candidate/media";
import { badRequest, rawJson, route } from "@/server/http";

// Port of pemira-api/internal/candidate/admin_http_handler.go UploadMedia (gallery files).
export const dynamic = "force-dynamic";

export const POST = route<{ candidateID: string }>(async (req, { params }) => {
  const me = await requireAuth(req, "admin");
  const candidateId = idParam(params.candidateID, "candidateID");
  const form = await readUploadForm(req);
  const raw = form.get("slot");
  let slot: MediaSlot = "poster";
  if (typeof raw === "string" && raw !== "") {
    const parsed = parseSlot(raw);
    if (!parsed) throw badRequest("INVALID_REQUEST", "slot tidak valid.");
    if (parsed === "profile") throw badRequest("INVALID_REQUEST", "Gunakan endpoint /media/profile untuk foto profil.");
    slot = parsed;
  }
  const file = await readUploadFile(form, slot);
  const saved = await mapAdminErrors(() => saveMedia(candidateId, { slot, ...file }, me.accountId));
  return rawJson({ id: saved.id, slot: saved.slot, content_type: saved.content_type, size: saved.size });
});
