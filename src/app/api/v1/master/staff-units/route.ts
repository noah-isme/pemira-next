import { publicShort, rawJson, route } from "@/server/http";
import { listStaffUnits, MASTER_CACHE, nilIfEmpty } from "@/server/master";

// Port of `GET /master/staff-units` (pemira-api/internal/master/handler.go GetStaffUnits). Public.
export const dynamic = "force-dynamic";

export const GET = route(async () => rawJson({ data: nilIfEmpty(await listStaffUnits()) }), {
  cache: publicShort(MASTER_CACHE.sMaxAge, MASTER_CACHE.staleWhileRevalidate),
});
