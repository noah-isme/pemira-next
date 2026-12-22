import { electionIdParam, mapElectionErrors } from "@/server/election/http";
import { getPublicPhases } from "@/server/election/public";
import { publicShort, rawJson, route } from "@/server/http";

// Port of `GET /elections/{electionID}/timeline` (pemira-api/internal/election/http_handler.go GetPublicPhases, alias of /phases). Public.
export const dynamic = "force-dynamic";

export const GET = route<{ electionID: string }>(
  async (_req, { params }) => {
    const id = electionIdParam(params.electionID);
    return rawJson(await mapElectionErrors(() => getPublicPhases(id)));
  },
  { cache: publicShort() },
);
