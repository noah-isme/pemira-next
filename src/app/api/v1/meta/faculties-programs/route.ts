import { publicShort, rawJson, route } from "@/server/http";
import { facultyProgramOptions, MASTER_CACHE } from "@/server/master";

// Port of `GET /meta/faculties-programs` (pemira-api/internal/master/handler.go GetFacultyPrograms). Public.
export const dynamic = "force-dynamic";

export const GET = route(async () => rawJson({ faculties: await facultyProgramOptions() }), {
  cache: publicShort(MASTER_CACHE.sMaxAge, MASTER_CACHE.staleWhileRevalidate),
});
