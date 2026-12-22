import { requireAuth } from "@/server/auth/require-auth";
import { ok, route } from "@/server/http";
import { requireVoterId, voterNotFound } from "@/server/voter/http";
import { deletePhoto } from "@/server/voter/profile";

export const dynamic = "force-dynamic";

/** DELETE /api/v1/voters/me/photo */
export const DELETE = route(async (req) => {
  if (!(await deletePhoto(requireVoterId(await requireAuth(req))))) throw voterNotFound();
  return ok({ success: true, message: "Foto profil berhasil dihapus" });
});
