import { publicShort, rawJson, route } from "@/server/http";
import { listLecturerPositions, MASTER_CACHE, nilIfEmpty } from "@/server/master";

// Port of `GET /master/lecturer-positions[?category=]` (pemira-api/internal/master/handler.go GetLecturerPositions). Public.
export const dynamic = "force-dynamic";

export const GET = route(
  async (req) => {
    const category = new URL(req.url).searchParams.get("category") ?? "";
    return rawJson({ data: nilIfEmpty(await listLecturerPositions(category === "" ? undefined : category)) });
  },
  { cache: publicShort(MASTER_CACHE.sMaxAge, MASTER_CACHE.staleWhileRevalidate) },
);
