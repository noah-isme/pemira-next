import { setPasswordWithCode } from "@/server/auth/account-codes";
import { clientIp } from "@/server/auth/throttle";
import { readBody, str } from "@/server/election/admin-http";
import { ok, route, unprocessable } from "@/server/http";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/auth/set-password `{ identifier, code, new_password }`: activates an account or resets its password
 * with a committee-issued code (register DEV-A10). It does not sign in.
 */
export const POST = route(async (req, { requestId }) => {
  const body = await readBody(req);
  const identifier = str(body, "identifier") ?? "";
  const code = str(body, "code") ?? "";
  const password = str(body, "new_password") ?? "";
  if (!identifier.trim() || !code.trim() || !password) throw unprocessable("VALIDATION_ERROR", "identifier, code, dan new_password wajib diisi.");
  if (identifier.length > 200 || identifier.includes("\u0000") || code.length > 100) throw unprocessable("VALIDATION_ERROR", "identifier atau code tidak valid.");
  // The rule of POST /voters/me/change-password, and the hasher's upper limit.
  const bytes = Buffer.byteLength(password, "utf8");
  if (bytes < 8 || !password.trim()) throw unprocessable("PASSWORD_TOO_SHORT", "Password minimal 8 karakter.");
  if (bytes > 1024) throw unprocessable("VALIDATION_ERROR", "new_password terlalu panjang.");
  await setPasswordWithCode({ identifier, code, password, ip: clientIp(req), requestId });
  return ok({ success: true, message: "Password berhasil disimpan. Silakan masuk." });
});
