import { requireAuth } from "@/server/auth/require-auth";
import { rawJson, route } from "@/server/http";
import { parsePositiveIntQuery } from "@/server/params";
import { allVotersFilter } from "@/server/roll/http";
import { listAllVoters } from "@/server/roll/queries";

export const dynamic = "force-dynamic";

/** GET /api/v1/admin/voters: every voter, by identifier (limit capped at 100; Go has no cap). */
export const GET = route(async (req) => {
  await requireAuth(req, "admin");
  const url = new URL(req.url);
  return rawJson(await listAllVoters(allVotersFilter(url), parsePositiveIntQuery(url, "page", 1), parsePositiveIntQuery(url, "limit", 50)));
});
