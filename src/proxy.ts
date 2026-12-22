import { NextResponse, type NextRequest } from "next/server";
import { areaOf, signInPathOf, turnAway } from "@/config/access";
import { ACCESS_COOKIE, REFRESH_COOKIE, verifyAccessToken } from "@/server/auth/token";

/**
 * Redirects page requests of the protected areas before any script runs (plan step 16, "Sessions").
 *
 * - no session: the sign-in page of the area; a role that may not see the area: `turnAway` (src/config/access.ts);
 * - an expired or unusable access cookie with a refresh cookie: the refresh route, which rotates and redirects
 *   back, or clears both cookies and goes to the sign-in page. The proxy itself only reads cookies.
 *
 * The role is the one in the signed token, up to 15 minutes old, and no database is asked: this decides which
 * page shell is sent, nothing else. Data is protected by `requireAuth` in every Route Handler.
 *
 * The matcher lists only the protected pages, so public pages, static assets and `/api/*` never invoke this
 * function (each invocation counts against the hosting quota). Next needs it as a literal; src/proxy.test.ts
 * compares it with `areaOf` for every page. `X-Pemira-Proxy` marks every answer this function had a part in.
 */
export const config = {
  matcher: [
    "/dashboard/:path*",
    "/voting/:path*",
    "/voting-tps/:path*",
    "/tps-panel/:path*",
    "/admin",
    // Everything under /admin except the sign-in page (and its client-navigation payloads, /admin/login.rsc).
    "/admin/((?!login(?:$|[./])).*)",
  ],
};

export const PROXY_HEADER = "x-pemira-proxy";

function mark(res: NextResponse): NextResponse {
  res.headers.set(PROXY_HEADER, "1");
  return res;
}

function redirect(req: NextRequest, to: string): NextResponse {
  const res = NextResponse.redirect(new URL(to, req.nextUrl), 303);
  res.headers.set("Cache-Control", "private, no-store");
  return mark(res);
}

export async function proxy(req: NextRequest): Promise<NextResponse> {
  const { pathname, search } = req.nextUrl;
  const area = areaOf(pathname);
  if (!area) return mark(NextResponse.next());

  const token = req.cookies.get(ACCESS_COOKIE)?.value;
  const verified = token ? await verifyAccessToken(token) : null;
  if (verified?.ok) {
    const elsewhere = turnAway(area, verified.claims.role);
    return elsewhere ? redirect(req, elsewhere) : mark(NextResponse.next());
  }
  if (req.cookies.get(REFRESH_COOKIE)?.value) {
    return redirect(req, `/api/v1/auth/refresh?next=${encodeURIComponent(pathname + search)}`);
  }
  return redirect(req, signInPathOf(area));
}
