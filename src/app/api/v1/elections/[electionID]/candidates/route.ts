import { idParam, mapCandidateErrors } from "@/server/candidate/http";
import { listPublicCandidates } from "@/server/candidate/public";
import { ok, publicShort, route } from "@/server/http";
import { parsePositiveIntQuery } from "@/server/params";

// Port of `GET /elections/{electionID}/candidates` (pemira-api/internal/candidate/http_handler.go ListPublic).
// Public. Never carries per-candidate numbers (DEV-C1): no `stats`, no `qr_code`.
export const dynamic = "force-dynamic";

export const GET = route<{ electionID: string }>(
  async (req, { params }) => {
    const electionId = idParam(params.electionID, "electionID");
    const url = new URL(req.url);
    const result = await mapCandidateErrors(() =>
      listPublicCandidates(electionId, {
        search: url.searchParams.get("search") ?? "",
        page: parsePositiveIntQuery(url, "page", 1),
        limit: parsePositiveIntQuery(url, "limit", 10),
      }),
    );
    return ok(result);
  },
  { cache: publicShort() },
);
