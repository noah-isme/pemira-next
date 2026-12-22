import { requireAuth } from "@/server/auth/require-auth";
import { rawJson, route } from "@/server/http";
import { getSettings } from "@/server/settings";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/settings */
export const GET = route(async (req) => {
  await requireAuth(req, "admin");
  return rawJson(await getSettings());
});
