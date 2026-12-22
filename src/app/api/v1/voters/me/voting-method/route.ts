import { requireAuth } from "@/server/auth/require-auth";
import { badRequest, notFound, ok, route } from "@/server/http";
import { optionalInt, optionalString, readJsonObject, requireVoterId } from "@/server/voter/http";
import { updateVotingMethod } from "@/server/voter/profile";

export const dynamic = "force-dynamic";

/** PUT /api/v1/voters/me/voting-method: the stated preference only; it authorises nothing. */
export const PUT = route(async (req) => {
  const voterId = requireVoterId(await requireAuth(req));
  const body = await readJsonObject(req);
  const electionId = optionalInt(body, "election_id");
  const method = optionalString(body, "preferred_method");
  if (!electionId) throw badRequest("VALIDATION_ERROR", "election_id wajib diisi");
  if (method !== "ONLINE" && method !== "TPS") throw badRequest("VALIDATION_ERROR", "preferred_method harus ONLINE atau TPS");
  switch (await updateVotingMethod(voterId, electionId, method)) {
    case "already_voted":
      throw badRequest("ALREADY_VOTED", "Tidak dapat mengubah metode voting karena sudah voting.");
    case "checked_in":
      throw badRequest("ALREADY_CHECKED_IN", "Tidak dapat mengubah ke ONLINE karena sudah check-in di TPS.");
    case "not_enrolled":
      throw notFound("NOT_FOUND", "Belum terdaftar di pemilu ini");
  }
  return ok({
    success: true,
    message: `Metode voting berhasil diubah ke ${method}`,
    new_method: method,
    warning: method === "ONLINE" ? "Jika sudah check-in TPS, perubahan tidak berlaku untuk election ini" : "",
  });
});
