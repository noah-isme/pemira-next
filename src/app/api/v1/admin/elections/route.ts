import { requireAuth } from "@/server/auth/require-auth";
import { rawJson, route, unprocessable } from "@/server/http";
import { createElection, listElections } from "@/server/election/admin";
import { bool, int, readBody, str } from "@/server/election/admin-http";
import { parsePositiveIntQuery } from "@/server/params";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/elections?year=&status=&search=&page=&limit= */
export const GET = route(async (req) => {
  await requireAuth(req, "admin");
  const url = new URL(req.url);
  const year = url.searchParams.get("year") ?? "";
  return rawJson(
    await listElections({
      year: /^[+-]?\d{1,9}$/.test(year) ? Number(year) : null,
      status: url.searchParams.get("status") || null,
      search: url.searchParams.get("search") ?? "",
      page: parsePositiveIntQuery(url, "page", 1),
      limit: parsePositiveIntQuery(url, "limit", 20),
    }),
  );
});

/** POST /api/v1/admin/elections (a new election is a DRAFT; its code is its slug, as Go). */
export const POST = route(async (req) => {
  await requireAuth(req, "admin");
  const body = await readBody(req);
  const create = {
    year: int(body, "year") ?? 0,
    name: str(body, "name") ?? "",
    slug: str(body, "slug") ?? "",
    online_enabled: bool(body, "online_enabled") ?? false,
    tps_enabled: bool(body, "tps_enabled") ?? false,
  };
  if (create.year <= 0 || !create.name || !create.slug) throw unprocessable("VALIDATION_ERROR", "year, name, dan slug wajib diisi.");
  return rawJson(await createElection(create), 201);
});
