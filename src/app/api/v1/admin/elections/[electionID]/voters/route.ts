import { requireAuth } from "@/server/auth/require-auth";
import { readBody } from "@/server/election/admin-http";
import { ok, route } from "@/server/http";
import { parsePositiveIntQuery } from "@/server/params";
import { upsertVoter } from "@/server/roll/admin";
import { idParam, rollFilter, upsertInput } from "@/server/roll/http";
import { listRoll } from "@/server/roll/queries";

export const dynamic = "force-dynamic";

type Params = { electionID: string };

/** GET /api/v1/admin/elections/{electionID}/voters: the roll, latest change first (limit capped at 100, as Go). */
export const GET = route<Params>(async (req, { params }) => {
  await requireAuth(req, "admin");
  const electionId = idParam(params.electionID);
  const url = new URL(req.url);
  return ok(await listRoll(electionId, rollFilter(url), parsePositiveIntQuery(url, "page", 1), parsePositiveIntQuery(url, "limit", 50)));
});

/** POST /api/v1/admin/elections/{electionID}/voters: enrol one voter, or overwrite the given fields of an enrolled one. */
export const POST = route<Params>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  const electionId = idParam(params.electionID);
  return ok(await upsertVoter(electionId, upsertInput(await readBody(req)), { accountId: me.accountId, sessionId: me.sessionId, requestId }));
});
