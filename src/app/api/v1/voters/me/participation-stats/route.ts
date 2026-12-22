import { requireAuth } from "@/server/auth/require-auth";
import { ok, route } from "@/server/http";
import { requireVoterId } from "@/server/voter/http";
import { getParticipationStats } from "@/server/voter/profile";

export const dynamic = "force-dynamic";

/** GET /api/v1/voters/me/participation-stats (`election_id` is accepted and ignored, as in Go). */
export const GET = route(async (req) => ok(await getParticipationStats(requireVoterId(await requireAuth(req)))));
