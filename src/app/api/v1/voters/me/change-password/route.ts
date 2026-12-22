import { requireAuth } from "@/server/auth/require-auth";
import { clientIp } from "@/server/auth/throttle";
import { badRequest, ok, route, unauthorized } from "@/server/http";
import { changePassword } from "@/server/voter/change-password";
import { optionalString, readJsonObject } from "@/server/voter/http";

export const dynamic = "force-dynamic";

/** POST /api/v1/voters/me/change-password: any signed-in account, as in Go. */
export const POST = route(async (req) => {
  const me = await requireAuth(req);
  const body = await readJsonObject(req);
  const current = optionalString(body, "current_password") ?? "";
  const next = optionalString(body, "new_password") ?? "";
  const confirm = optionalString(body, "confirm_password") ?? "";
  if (!current) throw badRequest("VALIDATION_ERROR", "current_password wajib diisi");
  if (!next) throw badRequest("VALIDATION_ERROR", "new_password wajib diisi");
  if (!confirm) throw badRequest("VALIDATION_ERROR", "confirm_password wajib diisi");
  if (next !== confirm) throw badRequest("PASSWORD_MISMATCH", "Konfirmasi password tidak cocok.");
  if (Buffer.byteLength(next) < 8) throw badRequest("PASSWORD_TOO_SHORT", "Password minimal 8 karakter.");
  if (Buffer.byteLength(next) > 1024) throw badRequest("VALIDATION_ERROR", "new_password terlalu panjang");
  if (current === next) throw badRequest("PASSWORD_SAME", "Password baru tidak boleh sama dengan password lama.");
  // Longer than the hasher accepts, so it cannot be the current password.
  if (Buffer.byteLength(current) > 1024 || !(await changePassword(me.accountId, clientIp(req), current, next))) {
    throw unauthorized("INVALID_PASSWORD", "Password saat ini salah.");
  }
  return ok({ success: true, message: "Password berhasil diubah" });
});
