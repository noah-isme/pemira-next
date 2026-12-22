import { electionIdParam } from "@/server/election/http";
import { ok, publicShort, route } from "@/server/http";
import { getResults } from "@/server/results";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/elections/{electionID}/results. Public. The first read after the election became due seals it. Before
 * that `state` says why there are no numbers: NOT_AVAILABLE (voting has not ended) or FINALISING.
 */
export const GET = route<{ electionID: string }>(async (_req, { params }) => ok(await getResults(electionIdParam(params.electionID))), { cache: publicShort() });
