import "server-only";
import { randomUUID } from "node:crypto";
import { now } from "../clock";
import { assertBearer } from "./bearer";
import { applyCachePolicy, PRIVATE, type CachePolicy } from "./cache";
import { toErrorResponse } from "./errors";
import { assertAllowedOrigin } from "./origin";

/**
 * Wrapper for every Route Handler under `src/app/api/v1/**` (and `/health`):
 *   export const GET = route(async (req, ctx) => ok(...), { cache: publicShort() });
 * - resolves `params`, assigns a request id (Vercel's `x-vercel-id` when present) and echoes it as
 *   `X-Request-Id`;
 * - refuses a non-GET request whose `Origin` is not on the allow-list (403 ORIGIN_NOT_ALLOWED, ./origin.ts)
 *   before the handler runs; `bearerOnly` replaces that check, see RouteOptions;
 * - maps every thrown error to the envelope (`toErrorResponse`): 503 + Retry-After for an unavailable
 *   database, never a hang and never an internal message in a 5xx body;
 * - applies the caching policy (default `private, no-store`);
 * - `audit5xx`: on the vote, check-in and import paths a 5xx writes an `admin_audit_log` row with the request
 *   id (plan "Hosting": runtime logs last one hour). Voter-side only, never a candidate.
 */
export type HandlerContext<P> = { params: P; requestId: string; startedAt: Date };
export type Handler<P> = (req: Request, ctx: HandlerContext<P>) => Promise<Response> | Response;
/**
 * `bearerOnly`: for a route that no page calls and that looks at no cookie. Names the secret callers must send as a bearer
 * token; `route()` compares it (401) in place of the `Origin` guard. That guard protects cookies: a page elsewhere has
 * neither the secret nor any use for the visitor's session here, and the callers (curl, a script) send no `Origin`.
 * Without a secret, or with a short one, every call is refused. The getter may throw to answer something else first.
 */
export type RouteOptions = { cache?: CachePolicy; audit5xx?: string; bearerOnly?: () => string | undefined };
type NextContext<P> = { params: Promise<P> };

export function requestIdOf(req: Request): string {
  const v = req.headers.get("x-vercel-id") ?? req.headers.get("x-request-id");
  return v && /^[\w:.-]{1,128}$/.test(v) ? v : randomUUID();
}

export function route<P extends Record<string, string | string[]> = Record<string, never>>(handler: Handler<P>, opts: RouteOptions = {}) {
  return async (req: Request, ctx?: NextContext<P>): Promise<Response> => {
    const requestId = requestIdOf(req);
    let res: Response;
    try {
      if (opts.bearerOnly) assertBearer(req, opts.bearerOnly());
      else assertAllowedOrigin(req);
      const params = ((await ctx?.params) ?? {}) as P;
      res = await handler(req, { params, requestId, startedAt: now() });
    } catch (err) {
      res = toErrorResponse(err, requestId);
    }
    if (res.status >= 500 && opts.audit5xx) await auditServerError(opts.audit5xx, req, res.status, requestId);
    res.headers.set("X-Request-Id", requestId);
    return applyCachePolicy(res, opts.cache ?? PRIVATE, req);
  };
}

async function auditServerError(action: string, req: Request, status: number, requestId: string) {
  try {
    const { writeAudit } = await import("../audit");
    await writeAudit(null, {
      action: `${action}.server_error`,
      entityType: "request",
      entityId: requestId,
      requestId,
      metadata: { status, method: req.method, path: new URL(req.url).pathname },
    });
  } catch (e) {
    console.error(`[api] ${requestId} could not write the 5xx audit row: ${e instanceof Error ? e.message : String(e)}`);
  }
}
