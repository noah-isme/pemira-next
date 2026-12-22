import { publicShort, rawJson, route } from "@/server/http";
import { listStaffPositions, MASTER_CACHE, nilIfEmpty } from "@/server/master";

// Port of `GET /master/staff-positions` (pemira-api/internal/master/handler.go GetStaffPositions). Public.
export const dynamic = "force-dynamic";

export const GET = route(async () => rawJson({ data: nilIfEmpty(await listStaffPositions()) }), {
  cache: publicShort(MASTER_CACHE.sMaxAge, MASTER_CACHE.staleWhileRevalidate),
});
