/**
 * In-process dispatch of `/api/v1/*` requests to the app's Route Handlers (the registry of
 * tests/integration/sweep/registry.ts), so the contract runner can record Next's answers on the integration
 * database without a running server. Static segments win over dynamic ones and a catch-all comes last, as in Next's router.
 */
import { nameAccount } from "../../contract/lib/transport";
import { discoverRoutes, type RouteEntry } from "../sweep/registry";

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;

const routes = discoverRoutes().sort((a, b) => Number(a.catchAll) - Number(b.catchAll) || a.params.length - b.params.length);

function matcher(r: RouteEntry): RegExp {
  const src = r.template
    .split("/")
    .map((seg) => (/^\{\w+\}$/.test(seg) ? (r.catchAll ? "(.+)" : "([^/]+)") : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("/");
  return new RegExp(`^${src}$`);
}

const compiled = routes.map((r) => ({ r, re: matcher(r) }));

/** The route entry and params a path resolves to, or null. */
export function resolveRoute(pathname: string): { route: RouteEntry; params: Record<string, string> } | null {
  for (const { r, re } of compiled) {
    const m = re.exec(pathname);
    if (m) return { route: r, params: Object.fromEntries(r.params.map((p, i) => [p, decodeURIComponent(m[i + 1])])) };
  }
  return null;
}

/**
 * A `fetch` that answers from the Route Handlers. Like the app's client it names the signed-in account in
 * `X-Expected-Account`, unless the test sets the header itself (an empty one counts as missing).
 * An unknown method answers 405 with no body; an unknown `/api/v1` path reaches the app's catch-all.
 */
export async function dispatch(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  nameAccount(headers);
  const req = new Request(url, { ...init, headers });
  const hit = resolveRoute(new URL(req.url).pathname);
  if (!hit) return new Response(null, { status: 404 });
  const mod = (await import(hit.route.file)) as Record<string, Handler | undefined>;
  const h = mod[req.method];
  if (!h) return new Response(null, { status: 405 });
  return h(req, { params: Promise.resolve(hit.params) });
}
