import "server-only";

/**
 * Caching policy (plan "Response caching"):
 * - authenticated or personal responses: `private, no-store` (the default of every handler);
 * - public, non-personal GETs: a short `s-maxage` with `stale-while-revalidate`, so the CDN answers polls
 *   without invoking a function (each invocation counts against Hobby's monthly quota);
 * - errors are never cached.
 * A request that carries credentials (an Authorization header or a session cookie) never gets a public
 * policy, whatever the handler asked for.
 */
export type CachePolicy =
  | { kind: "private" }
  | { kind: "public"; sMaxAge: number; staleWhileRevalidate: number };

export const PRIVATE: CachePolicy = { kind: "private" };

/** Default for public reads: 10 s at the CDN, then up to 30 s stale while it revalidates. */
export function publicShort(sMaxAge = 10, staleWhileRevalidate = 30): CachePolicy {
  if (!Number.isInteger(sMaxAge) || sMaxAge < 1 || sMaxAge > 300) throw new RangeError("s-maxage must be 1..300 s");
  if (!Number.isInteger(staleWhileRevalidate) || staleWhileRevalidate < 0 || staleWhileRevalidate > 600) throw new RangeError("stale-while-revalidate must be 0..600 s");
  return { kind: "public", sMaxAge, staleWhileRevalidate };
}

/**
 * Prefix of every cookie this app sets for a session (step 15 names its cookies with it). A request carrying
 * such a cookie is treated as authenticated for caching.
 */
export const SESSION_COOKIE_PREFIX = "pemira_";

export function carriesCredentials(req: Request): boolean {
  if (req.headers.has("authorization")) return true;
  const cookie = req.headers.get("cookie") ?? "";
  return cookie.split(";").some((c) => c.trim().startsWith(SESSION_COOKIE_PREFIX));
}

export function cacheControlFor(policy: CachePolicy, req: Request, status: number): string {
  if (status >= 400 || policy.kind === "private" || carriesCredentials(req) || req.method !== "GET") return "private, no-store";
  return `public, s-maxage=${policy.sMaxAge}, stale-while-revalidate=${policy.staleWhileRevalidate}`;
}

export function applyCachePolicy(res: Response, policy: CachePolicy, req: Request): Response {
  // No `Vary`: a public body is the same for everyone, and a credentialed request never produces a public one.
  res.headers.set("Cache-Control", cacheControlFor(policy, req, res.status));
  return res;
}
