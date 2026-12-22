import { publicShort, rawJson, route } from "@/server/http";
import { listFaculties, MASTER_CACHE, nilIfEmpty } from "@/server/master";

// Port of `GET /master/faculties` (pemira-api/internal/master/handler.go GetFaculties). Public.
export const dynamic = "force-dynamic";

export const GET = route(async () => rawJson({ data: nilIfEmpty(await listFaculties()) }), {
  cache: publicShort(MASTER_CACHE.sMaxAge, MASTER_CACHE.staleWhileRevalidate),
});
