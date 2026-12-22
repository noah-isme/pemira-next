import { requireAuth } from "@/server/auth/require-auth";
import { rawJson, route, unprocessable } from "@/server/http";
import { electionSealed, getAdminRow, patchGeneralInfo, toAdminElection, toGeneralInfo, updateColumns, type GeneralPatch } from "@/server/election/admin";
import { bool, int, readBody, str, time, WINDOW_FIELDS, type Body } from "@/server/election/admin-http";
import { electionIdParam } from "@/server/election/http";

export const dynamic = "force-dynamic";
type P = { electionID: string };

/** GET /api/v1/admin/elections/{electionID} */
export const GET = route<P>(async (req, { params }) => {
  await requireAuth(req, "admin");
  return rawJson(toGeneralInfo(await getAdminRow(electionIdParam(params.electionID))));
});

const VOTING_FIELDS = ["voting_start_at", "voting_end_at"] as const;

/** Whether the body asks for another voting window or status than the election has. */
async function touchesSealedState(id: number, body: Body): Promise<boolean> {
  if (![...VOTING_FIELDS, "status"].some((k) => body[k] !== undefined && body[k] !== null)) return false;
  const e = await getAdminRow(id);
  if (!e.sealed_at) return false;
  const status = str(body, "status");
  return (status !== null && status !== e.status) || VOTING_FIELDS.some((k) => {
    const t = time(body, k);
    return t !== null && t.getTime() !== e[k]?.getTime();
  });
}

/** PUT /api/v1/admin/elections/{electionID}: general fields, channels and phase windows. */
export const PUT = route<P>(async (req, { params, requestId }) => {
  const me = await requireAuth(req, "admin");
  const id = electionIdParam(params.electionID);
  const body = await readBody(req);
  if (await touchesSealedState(id, body)) throw electionSealed();
  const set: Record<string, unknown> = {};
  const put = (k: string, v: unknown) => {
    if (v !== null) set[k] = v;
  };
  put("year", int(body, "year"));
  for (const k of ["name", "slug"]) put(k, str(body, k));
  for (const k of ["online_enabled", "tps_enabled"]) put(k, bool(body, k));
  for (const k of [...WINDOW_FIELDS, "announcement_at", "finished_at"]) put(k, time(body, k));
  return rawJson(toAdminElection(await updateColumns(id, set, { accountId: me.accountId, requestId })));
});

/** PATCH /api/v1/admin/elections/{electionID}: general information. */
export const PATCH = route<P>(async (req, { params }) => {
  await requireAuth(req, "admin");
  const id = electionIdParam(params.electionID);
  const body = await readBody(req);
  if (await touchesSealedState(id, body)) throw electionSealed();
  const patch: GeneralPatch = {};
  const year = int(body, "year");
  if (year !== null) patch.year = year;
  for (const k of ["code", "slug", "name", "description", "academic_year"] as const) {
    const v = str(body, k);
    if (v !== null) patch[k] = v;
  }
  if (Object.keys(patch).length === 0) throw unprocessable("INVALID_INPUT", "Minimal satu field diisi.");
  const e = await patchGeneralInfo(id, patch);
  return rawJson({
    success: true,
    data: {
      id: e.id,
      year: e.year,
      code: e.code,
      slug: e.slug,
      name: e.name,
      description: e.description,
      academic_year: e.academic_year ?? `${e.year - 1}/${e.year}`,
      status: e.status,
    },
  });
});
