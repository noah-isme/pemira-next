import { idParam, mapCandidateErrors } from "@/server/candidate/http";
import { getPublicCandidate } from "@/server/candidate/public";
import { ok, publicShort, route } from "@/server/http";

// Port of `GET /elections/{electionID}/candidates/{candidateID}` (pemira-api/internal/candidate/http_handler.go
// DetailPublic). Public. Never carries per-candidate numbers (DEV-C2): no `stats`, no `qr_code`.
export const dynamic = "force-dynamic";

export const GET = route<{ electionID: string; candidateID: string }>(
  async (_req, { params }) => {
    const electionId = idParam(params.electionID, "electionID");
    const candidateId = idParam(params.candidateID, "candidateID");
    return ok(await mapCandidateErrors(() => getPublicCandidate(electionId, candidateId)));
  },
  { cache: publicShort() },
);
