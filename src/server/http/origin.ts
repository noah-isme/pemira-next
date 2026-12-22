import "server-only";
import type { ServerEnv } from "@/env/schema";
import { getServerEnv } from "@/env/server";
import { forbidden } from "./errors";

/**
 * The `Origin` allow-list for every method that may change state (plan "Sessions"), the second line of defence
 * against cross-site requests next to `SameSite=Lax`. Applied by `route()` to every handler, sign-in included.
 *
 * Browsers send `Origin` on every non-GET request, same-origin ones too, so a request without it (or with
 * `null`) did not come from a page of this app and is refused. GET handlers must not change state on behalf of
 * the user; the one GET that writes (the refresh route) only rotates the caller's own session.
 */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function allowedOrigins(env: Pick<ServerEnv, "APP_ORIGINS" | "VERCEL_ENV" | "VERCEL_URL" | "VERCEL_BRANCH_URL"> = getServerEnv()): string[] {
  if (env.VERCEL_ENV !== "preview") return env.APP_ORIGINS;
  return [...env.APP_ORIGINS, ...[env.VERCEL_URL, env.VERCEL_BRANCH_URL].filter(Boolean).map((host) => `https://${host}`)];
}

export function assertAllowedOrigin(req: Request): void {
  if (SAFE_METHODS.has(req.method)) return;
  const origin = req.headers.get("origin");
  if (!origin || !allowedOrigins().includes(origin)) throw forbidden("ORIGIN_NOT_ALLOWED", "Permintaan ditolak: asal permintaan tidak diizinkan.");
}
