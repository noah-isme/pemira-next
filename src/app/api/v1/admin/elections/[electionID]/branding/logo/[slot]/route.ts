import { requireAuth } from "@/server/auth/require-auth";
import { badRequest, rawJson, route } from "@/server/http";
import { deleteLogo, logoUrl, MAX_FORM_BYTES, MAX_LOGO_BYTES, parseSlot, saveLogo, tooLarge } from "@/server/election/branding";
import { electionIdParam } from "@/server/election/http";

export const dynamic = "force-dynamic";
type P = { electionID: string; slot: string };

/** GET: 302 to the public URL of the stored logo. */
export const GET = route<P>(async (req, { params }) => {
  await requireAuth(req, "admin");
  const url = await logoUrl(electionIdParam(params.electionID), parseSlot(params.slot));
  return new Response(null, { status: 302, headers: { Location: url } });
});

/** POST multipart `file`: PNG or JPEG up to 2 MB, stored in the branding bucket. */
export const POST = route<P>(async (req, { params }) => {
  const me = await requireAuth(req, "admin");
  const electionId = electionIdParam(params.electionID);
  const slot = parseSlot(params.slot);
  if (Number(req.headers.get("content-length") ?? 0) > MAX_FORM_BYTES) throw tooLarge();
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    throw badRequest("VALIDATION_ERROR", "Gagal membaca form upload.");
  }
  const file = form.get("file");
  if (!(file instanceof Blob)) throw badRequest("VALIDATION_ERROR", "Field file wajib diisi.");
  if (file.size > MAX_LOGO_BYTES) throw tooLarge();
  return rawJson(await saveLogo(electionId, slot, new Uint8Array(await file.arrayBuffer()), me.accountId));
});

/** DELETE: clears the slot and removes the stored object. */
export const DELETE = route<P>(async (req, { params }) => {
  const me = await requireAuth(req, "admin");
  return rawJson(await deleteLogo(electionIdParam(params.electionID), parseSlot(params.slot), me.accountId));
});
