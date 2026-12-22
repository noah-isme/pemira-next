/**
 * The published-data check (plan "Verification" 2, step 23): on a sealed election, collects every per-candidate vector
 * that any GET handler answers to any role. Each must be a sum of whole stored groups; the same numbers must come
 * back unchanged from every read and every endpoint; and no combination of them may give a group under five.
 *
 * The election has the difficult shapes at once: ONLINE of 3, two stations of 50, and one station of 7.
 */
import { beforeAll, describe, expect, test } from "vitest";
import { findPerCandidateCounts } from "../../contract/lib/per-candidate";
import { TARGET_SEED } from "../../contract/seed/target";
import { readXlsxRows } from "../../e2e/support/xlsx";
import { accounted, isPublishable, reachable, unions, vectorsIn, type Vector } from "../../secrecy/lib/published";
import { testDb } from "../support/db";
import { dispatch } from "../support/dispatch";
import { addVotes, spread, storedGroups } from "../support/results";
import { loadTargetSeed } from "../support/seed";
import { callsFor, NON_JSON } from "./calls";
import { discoverRoutes } from "./registry";
import { ROLES, signInAll, type Credentials, type SweepRole } from "./sessions";

const { query } = await import("@/server/db");

const E = TARGET_SEED.openElectionId;

describe(`published data of a sealed election on ${testDb().engine}`, () => {
  let credentials: Record<SweepRole, Credentials>;
  let groups: Record<string, number>[];
  const vectors: Vector[] = [];
  const names: string[] = [];

  beforeAll(async () => {
    await loadTargetSeed();
    const candidates = [...TARGET_SEED.candidates[E]];
    const [t1, t2] = TARGET_SEED.tps[E];
    const t3 = (
      await query<{ id: number }>(
        `INSERT INTO tps (election_id, code, name, location, status, voting_date, open_time, close_time)
         VALUES ($1, 'KECIL', 'TPS Kecil', 'Aula', 'ACTIVE', current_date, '08:00', '16:00') RETURNING id`,
        [E],
      )
    ).rows[0].id;
    // The candidate names stand out in any export.
    for (const id of candidates) {
      names.push(`Calon-Unik-${id}`);
      await query("UPDATE candidates SET name = $2 WHERE id = $1", [id, `Calon-Unik-${id}`]);
    }
    await addVotes(E, candidates, [
      { tpsId: null, counts: [2, 1, 0] },
      { tpsId: t1, counts: [25, 20, 5] },
      { tpsId: t2, counts: [...spread(50)] },
      { tpsId: t3, counts: [4, 2, 1] },
    ]);
    credentials = await signInAll();
    const closed = await dispatch(`http://localhost/api/v1/admin/elections/${E}/actions/close-voting`, { method: "POST", headers: { ...credentials.ADMIN, origin: "http://localhost" } });
    expect(await closed.json()).toMatchObject({ data: { seal: { state: "SEALED" } } });
    expect(await storedGroups(E)).toEqual({ ONLINE: "RESIDUAL", [`TPS:${t1}`]: `TPS:${t1}`, [`TPS:${t2}`]: `TPS:${t2}`, [`TPS:${t3}`]: "RESIDUAL" });

    // Independently of the application: the votes of each stored group.
    const rows = (
      await query<{ g: string; k: number; n: number }>(
        `SELECT g.group_key AS g, v.candidate_id AS k, count(*) AS n FROM votes v
           JOIN published_groups g ON g.election_id = v.election_id AND g.leaf_key = CASE WHEN v.tps_id IS NULL THEN 'ONLINE' ELSE 'TPS:' || v.tps_id END
          WHERE v.election_id = $1 GROUP BY 1, 2`,
        [E],
      )
    ).rows;
    groups = [...new Set(rows.map((r) => r.g))].map((g) => Object.fromEntries(candidates.map((k) => [k, rows.find((r) => r.g === g && r.k === k)?.n ?? 0])));
  });

  test("every per-candidate vector of every endpoint, for every role, is a sum of whole stored groups", async () => {
    const problems: string[] = [];
    for (const r of discoverRoutes()) {
      const { GET } = (await import(r.file)) as { GET?: (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response> };
      if (!GET || r.template === "/api/v1/auth/refresh") continue; // ends the session it is called with
      for (const call of callsFor(r, [E])) {
        for (const role of ROLES) {
          const get = () => GET(new Request(call.url, { headers: credentials[role] }), { params: Promise.resolve(call.params) });
          const where = `${role} ${call.url.replace("http://localhost", "")}`;
          const res = await get();
          if (res.status >= 500) problems.push(`${where}: ${res.status}`);
          if (!(res.headers.get("content-type") ?? "").includes("json")) {
            // Exports carry no per-candidate number: they do not name a candidate at all.
            const bytes = Buffer.from(await res.arrayBuffer());
            const text = /spreadsheet/.test(res.headers.get("content-type") ?? "") ? JSON.stringify(readXlsxRows(bytes)) : bytes.toString("latin1");
            if (names.some((n) => text.includes(n))) problems.push(`${where}: an export names a candidate`);
            if (res.ok && res.status !== 204 && !NON_JSON[r.template]) problems.push(`${where}: undeclared non-JSON answer`);
            continue;
          }
          const text = await res.text();
          const found = vectorsIn(JSON.parse(text), where);
          vectors.push(...found);
          const findings = findPerCandidateCounts(JSON.parse(text)).length;
          if (findings !== accounted(found)) problems.push(`${where}: ${findings} per-candidate findings, ${accounted(found)} collected`);
          if (found.length > 0 && JSON.stringify(vectorsIn(JSON.parse(await (await get()).text()), where)) !== JSON.stringify(found)) problems.push(`${where}: a second read differs`);
        }
      }
    }
    expect(problems).toEqual([]);
    const allowed = unions(groups);
    for (const v of vectors) expect(isPublishable(v, allowed), `${v.where} ${JSON.stringify(v.votes)}`).toBe(true);
    // They were found where they are published, and only there.
    const sources = [...new Set(vectors.map((v) => v.where.split(" ")[1].split("?")[0].replace(/\/\d+(?=\/|$)/g, "/{id}")))].sort();
    expect(sources).toEqual(["/api/v1/admin/elections/{id}/candidates", "/api/v1/admin/elections/{id}/candidates/{id}", "/api/v1/admin/monitoring/live-count/{id}", "/api/v1/elections/{id}/results"]);
    expect(vectors.filter((v) => v.where.startsWith("STUDENT")).every((v) => v.where.includes("/results"))).toBe(true);
  });

  test("the results are byte-identical on every read and for every role", async () => {
    const read = async (role: SweepRole) => (await dispatch(`http://localhost/api/v1/elections/${E}/results`, { headers: credentials[role] })).text();
    const bodies = new Set<string>();
    for (const role of [...ROLES, ...ROLES]) bodies.add(await read(role));
    expect(bodies.size).toBe(1);
  });

  test("subtraction recovers no group under five", () => {
    const { published, totals } = reachable(groups, vectors);
    expect(published).toBeGreaterThanOrEqual(4); // the overall numbers and three groups
    expect(totals.length).toBeGreaterThan(0);
    for (const votes of totals) expect(votes).toBeGreaterThanOrEqual(5);
  });
});
