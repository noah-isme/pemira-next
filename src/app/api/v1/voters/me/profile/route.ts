import { requireAuth } from "@/server/auth/require-auth";
import { badRequest, ok, route } from "@/server/http";
import { optionalInt, optionalString, readJsonObject, requireVoterId, voterNotFound } from "@/server/voter/http";
import { updateProfile } from "@/server/voter/profile";

export const dynamic = "force-dynamic";

// Go's two patterns (internal/voter/service.go).
const EMAIL = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
const PHONE = /^(08|\+62)[0-9]{8,13}$/;

/** PUT /api/v1/voters/me/profile: contact fields as Go, plus the identity fields the page sends (DEV-W2). */
export const PUT = route(async (req) => {
  const voterId = requireVoterId(await requireAuth(req));
  const body = await readJsonObject(req);
  const edit = {
    email: optionalString(body, "email"),
    phone: optionalString(body, "phone"),
    photo_url: optionalString(body, "photo_url"),
    faculty_code: optionalString(body, "faculty_code"),
    study_program_code: optionalString(body, "study_program_code"),
    cohort_year: optionalInt(body, "cohort_year"),
    class_label: optionalString(body, "class_label"),
  };
  if (edit.email && (edit.email.length > 254 || !EMAIL.test(edit.email))) throw badRequest("INVALID_EMAIL", "Format email tidak valid.");
  if (edit.phone && !PHONE.test(edit.phone)) {
    throw badRequest("INVALID_PHONE", "Format nomor telepon tidak valid. Gunakan format 08xxx atau +62xxx.");
  }
  if (edit.photo_url && edit.photo_url.length > 2048) throw badRequest("VALIDATION_ERROR", "photo_url terlalu panjang");
  const updated = await updateProfile(voterId, edit);
  if (!updated) throw voterNotFound();
  return ok({ success: true, message: "Profil berhasil diperbarui", updated_fields: updated });
});
