import { clearedCookieHeaders, sessionCookieHeaders } from "@/server/auth/cookies";
import { readCookie } from "@/server/auth/require-auth";
import { refreshSession } from "@/server/auth/session";
import { ACCESS_TOKEN_TTL_SECONDS, REFRESH_COOKIE } from "@/server/auth/token";
import { ApiError, badRequest, fail, rawJson, route, sameOriginPath } from "@/server/http";

// Refresh on cookies (DEV-S3; Go's `POST /auth/refresh` never worked).
// - POST: for the client. `{ expires_in }` and new cookies, or 401/403 with the cookies cleared.
// - GET ?next=/path: for page requests with an expired access cookie (src/proxy.ts, step 16). Rotates and
//   redirects to `next`; without a usable session it clears the cookies and redirects to the sign-in page, so
//   the proxy cannot send the browser back here in a loop.
export const dynamic = "force-dynamic";

export const POST = route(async (req, { requestId }) => {
  try {
    const cookies = await refreshSession(readCookie(req, REFRESH_COOKIE), requestId);
    return rawJson({ expires_in: ACCESS_TOKEN_TTL_SECONDS }, 200, sessionCookieHeaders(cookies));
  } catch (e) {
    if (e instanceof ApiError) return fail(e.status, e.code, e.message, e.details, clearedCookieHeaders());
    throw e;
  }
});

/** The target of the redirect: a same-origin page. API paths are refused (this route would redirect to itself). */
function target(req: Request): string {
  const path = sameOriginPath(new URL(req.url).searchParams.get("next") ?? "/");
  if (!path || /^\/api(?:[/?#]|$)/i.test(path)) throw badRequest("INVALID_REDIRECT", "Tujuan pengalihan tidak valid.");
  return path;
}

const signInPage = (path: string) => (/^\/(?:admin|tps-panel)(?:[/?#]|$)/.test(path) ? "/admin/login" : "/login");

function redirect(location: string, headers: Headers): Response {
  headers.set("Location", location);
  return new Response(null, { status: 303, headers });
}

export const GET = route(async (req, { requestId }) => {
  const path = target(req); // before anything is rotated
  try {
    return redirect(path, sessionCookieHeaders(await refreshSession(readCookie(req, REFRESH_COOKIE), requestId)));
  } catch (e) {
    if (e instanceof ApiError) return redirect(signInPage(path), clearedCookieHeaders());
    throw e;
  }
});
