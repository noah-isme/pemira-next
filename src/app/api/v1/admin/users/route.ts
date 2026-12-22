import { requireAuth } from "@/server/auth/require-auth";
import { ok, route } from "@/server/http";
import { createUser, listUsers } from "@/server/adminuser";
import { createInput } from "@/server/adminuser/http";
import { readBody } from "@/server/election/admin-http";
import { parsePositiveIntQuery } from "@/server/params";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/users?search=&role=&active=&page=&limit= (limit capped at 100, as Go). */
export const GET = route(async (req) => {
  await requireAuth(req, "admin");
  const url = new URL(req.url);
  const active = url.searchParams.get("active");
  return ok(
    await listUsers({
      search: (url.searchParams.get("search") ?? "").trim(),
      role: (url.searchParams.get("role") ?? "").trim().toUpperCase(),
      active: active ? active.toLowerCase() === "true" : null,
      page: parsePositiveIntQuery(url, "page", 1),
      limit: parsePositiveIntQuery(url, "limit", 50),
    }),
  );
});

/** POST /api/v1/admin/users */
export const POST = route(async (req, { requestId }) => {
  const me = await requireAuth(req, "admin");
  return ok(await createUser(createInput(await readBody(req)), { accountId: me.accountId, sessionId: me.sessionId, requestId }), 201);
});
