/**
 * Pluggable auth transport for the contract harness.
 *
 * - BearerTransport: the Go oracle's transport. The
 *   session is the `access_token` (and `refresh_token`) from the login/registration
 *   response body; requests carry `Authorization: Bearer <token>`.
 * - CookieTransport: Next.js (plan step 15). The session is the cookie jar filled from
 *   `Set-Cookie` headers of the login/refresh response; requests carry `Cookie`.
 *   A same-origin `Origin` header is sent on non-GET requests, as a browser would, and `X-Expected-Account` on
 *   every request with a session, as the app's client does.
 *
 * Select with CONTRACT_AUTH_TRANSPORT=bearer|cookie (default: bearer when CONTRACT_ORACLE=go, else cookie).
 */

import { ACCOUNT_HEADER } from "../../../src/config/access";

export interface Session {
  /** Role label used in the scenario (admin, operator, studentA, ...). */
  label: string;
  bearer?: string;
  refresh?: string;
  cookies?: Map<string, string>;
}

export interface AuthTransport {
  readonly name: "bearer" | "cookie";
  /** Build a session from a login-like response. Returns null if nothing usable. */
  capture(label: string, res: { headers: Headers; body: unknown }): Session | null;
  /** Add credentials (and anything else the transport needs) to outgoing headers. */
  apply(session: Session | undefined, headers: Headers, method: string, baseUrl: string): void;
}

function dataOf(body: unknown): Record<string, unknown> | undefined {
  if (body && typeof body === "object" && "data" in (body as object)) {
    const d = (body as { data: unknown }).data;
    if (d && typeof d === "object") return d as Record<string, unknown>;
  }
  // Some Go handlers write the payload without the `data` envelope (response.JSON).
  if (body && typeof body === "object") return body as Record<string, unknown>;
  return undefined;
}

export class BearerTransport implements AuthTransport {
  readonly name = "bearer" as const;
  capture(label: string, res: { headers: Headers; body: unknown }): Session | null {
    const d = dataOf(res.body);
    const tok = d?.access_token ?? (d?.token as Record<string, unknown> | undefined)?.access_token;
    if (typeof tok !== "string" || !tok) return null;
    const refresh = typeof d?.refresh_token === "string" ? (d.refresh_token as string) : undefined;
    return { label, bearer: tok, refresh };
  }
  apply(session: Session | undefined, headers: Headers): void {
    if (session?.bearer) headers.set("Authorization", `Bearer ${session.bearer}`);
  }
}

/** Parse Set-Cookie header values into name -> value (attributes dropped). */
export function parseSetCookies(values: string[]): Map<string, string> {
  const jar = new Map<string, string>();
  for (const v of values) {
    const first = v.split(";", 1)[0];
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    // An expired/cleared cookie removes the entry.
    if (value === "" || /max-age=0/i.test(v) || /expires=thu, 01 jan 1970/i.test(v)) jar.delete(name);
    else jar.set(name, value);
  }
  return jar;
}

/** The account the access cookie of a `Cookie` header was issued to; null without a readable one. */
export function accountOfCookies(cookieHeader: string | null): string | null {
  const payload = /(?:^|;\s*)pemira_access=[^.;]+\.([^.;]+)\./.exec(cookieHeader ?? "")?.[1];
  if (!payload) return null;
  try {
    return String((JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { sub: unknown }).sub);
  } catch {
    return null;
  }
}

/** What the app's own client adds to a request: the account of the page, here always the one that is signed in. */
export function nameAccount(headers: Headers): void {
  const account = accountOfCookies(headers.get("cookie"));
  if (account !== null && !headers.has(ACCOUNT_HEADER)) headers.set(ACCOUNT_HEADER, account);
}

export class CookieTransport implements AuthTransport {
  readonly name = "cookie" as const;
  capture(label: string, res: { headers: Headers; body: unknown }): Session | null {
    const set = res.headers.getSetCookie?.() ?? [];
    const jar = parseSetCookies(set);
    if (jar.size === 0) return null;
    return { label, cookies: jar };
  }
  apply(session: Session | undefined, headers: Headers, method: string, baseUrl: string): void {
    if (session?.cookies && session.cookies.size > 0) {
      headers.set(
        "Cookie",
        [...session.cookies].map(([k, v]) => `${k}=${v}`).join("; "),
      );
    }
    if (method !== "GET" && method !== "HEAD") headers.set("Origin", new URL(baseUrl).origin);
    nameAccount(headers);
  }
}

export function transportFromEnv(env: Record<string, string | undefined> = process.env): AuthTransport {
  const t = (env.CONTRACT_AUTH_TRANSPORT ?? (env.CONTRACT_ORACLE === "go" ? "bearer" : "cookie")).toLowerCase();
  if (t === "cookie") return new CookieTransport();
  if (t === "bearer") return new BearerTransport();
  throw new Error(`CONTRACT_AUTH_TRANSPORT must be bearer or cookie, got ${t}`);
}
