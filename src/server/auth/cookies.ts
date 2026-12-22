import "server-only";
import { now } from "../clock";
import { ACCESS_COOKIE, REFRESH_COOKIE } from "./token";

/**
 * The two session cookies (plan "Sessions"): `HttpOnly; Secure; SameSite=Lax; Path=/`. The path is `/` for the
 * refresh cookie too, because `proxy.ts` (step 16) must see on a page request that one exists.
 * Voters get browser-session cookies (no Max-Age); staff cookies last as long as the refresh token. The access
 * cookie outlives the 15-minute token inside it, so an expired token is told apart from a missing one.
 */
export type SessionCookies = { accessToken: string; refreshToken: string; expiresAt: Date; persistent: boolean };

const ATTRIBUTES = "Path=/; HttpOnly; Secure; SameSite=Lax";

export function sessionCookieHeaders(s: SessionCookies): Headers {
  const maxAge = Math.max(1, Math.floor((s.expiresAt.getTime() - now().getTime()) / 1000));
  const attributes = s.persistent ? `${ATTRIBUTES}; Max-Age=${maxAge}` : ATTRIBUTES;
  const h = new Headers();
  h.append("Set-Cookie", `${ACCESS_COOKIE}=${s.accessToken}; ${attributes}`);
  h.append("Set-Cookie", `${REFRESH_COOKIE}=${s.refreshToken}; ${attributes}`);
  return h;
}

export function clearedCookieHeaders(): Headers {
  const h = new Headers();
  for (const name of [ACCESS_COOKIE, REFRESH_COOKIE]) h.append("Set-Cookie", `${name}=; ${ATTRIBUTES}; Max-Age=0`);
  return h;
}
