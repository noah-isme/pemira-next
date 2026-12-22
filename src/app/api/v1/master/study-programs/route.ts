import { badRequest, publicShort, rawJson, route } from "@/server/http";
import { listStudyPrograms, MASTER_CACHE, nilIfEmpty } from "@/server/master";

// Port of `GET /master/study-programs[?faculty_id=]` (pemira-api/internal/master/handler.go GetStudyPrograms). Public.
export const dynamic = "force-dynamic";

export const GET = route(
  async (req) => {
    const raw = new URL(req.url).searchParams.get("faculty_id") ?? "";
    let facultyId: number | undefined;
    if (raw !== "") {
      // Go: strconv.ParseInt(s, 10, 64); a sign is allowed, anything else is a 400.
      const n = /^[+-]?\d{1,18}$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(n)) throw badRequest("VALIDATION_ERROR", "Invalid faculty_id");
      facultyId = n;
    }
    return rawJson({ data: nilIfEmpty(await listStudyPrograms(facultyId)) });
  },
  { cache: publicShort(MASTER_CACHE.sMaxAge, MASTER_CACHE.staleWhileRevalidate) },
);
