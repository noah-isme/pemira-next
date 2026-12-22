import { clearedCookieHeaders } from "@/server/auth/cookies";
import { missingToken, readCookie } from "@/server/auth/require-auth";
import { logout } from "@/server/auth/session";
import { ACCESS_COOKIE, REFRESH_COOKIE } from "@/server/auth/token";
import { rawJson, route } from "@/server/http";

// Port of `POST /auth/logout` on cookies (DEV-S2): revokes the presented session and clears the cookies; needs no
// body. Works with an expired access token as long as the refresh cookie is there.
export const dynamic = "force-dynamic";

export const POST = route(async (req) => {
  const access = readCookie(req, ACCESS_COOKIE);
  const refresh = readCookie(req, REFRESH_COOKIE);
  if (!access && !refresh) throw missingToken();
  await logout(access, refresh);
  return rawJson({ message: "Logged out successfully." }, 200, clearedCookieHeaders());
});
