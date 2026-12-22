import { publicShort, rawJson, route } from "@/server/http";
import { listLecturerUnits, MASTER_CACHE, nilIfEmpty } from "@/server/master";

// Port of `GET /master/lecturer-units` (pemira-api/internal/master/handler.go GetLecturerUnits). Public.
export const dynamic = "force-dynamic";

export const GET = route(async () => rawJson({ data: nilIfEmpty(await listLecturerUnits()) }), {
  cache: publicShort(MASTER_CACHE.sMaxAge, MASTER_CACHE.staleWhileRevalidate),
});
