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
import { testDb } from "../support/db";
import { dispatch } from "../support/dispatch";
import { addVotes, spread, storedGroups } from "../support/results";
import { loadTargetSeed } from "../support/seed";
import { callsFor, NON_JSON } from "./calls";
import { discoverRoutes } from "./registry";
import { ROLES, signInAll, type Credentials, type SweepRole } from "./sessions";

const { query } = await import("@/server/db");

const E = TARGET_SEED.openElectionId;
/** Votes per candidate id; `partial` when the answer holds one candidate only. */
type Vector = { where: string; votes: Record<string, number>; partial: boolean };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
/** The votes of one candidate object: `votes` next to `candidate_id`, or `stats.total_votes` next to `id`. */
function entry(v: unknown): [string, number] | null {
  if (!isObj(v)) return null;
  if (typeof v.votes === "number" && v.candidate_id !== undefined) return [String(v.candidate_id), v.votes];
  if (isObj(v.stats) && typeof v.stats.total_votes === "number") return [String(v.id), v.stats.total_votes];
  return null;
}

function vectorsIn(body: unknown, where: string): Vector[] {
  const out: Vector[] = [];
  const walk = (v: unknown, path: string) => {
    if (Array.isArray(v)) {
      const entries = v.map(entry);
      if (v.length > 0 && entries.every((e) => e !== null)) out.push({ where: `${where} ${path}`, votes: Object.fromEntries(entries as [string, number][]), partial: false });
      else v.forEach((x, i) => walk(x, `${path}[${i}]`));
      return;
    }
    if (!isObj(v)) return;
    const single = entry(v);
    if (single) out.push({ where: `${where} ${path}`, votes: Object.fromEntries([single]), partial: true });
    for (const [k, x] of Object.entries(v)) {
      if (k === "candidate_votes" && isObj(x) && Object.keys(x).length > 0) out.push({ where: `${where} ${path}.${k}`, votes: x as Record<string, number>, partial: false });
      else walk(x, `${path}.${k}`);
    }
  };
  walk(body, "$");
  return out;
}
/** How many findings of the shared detector (tests/contract/lib/per-candidate.ts) the vectors account for. */
const accounted = (vs: Vector[]) => vs.reduce((n, v) => n + (v.where.endsWith(".candidate_votes") ? 1 : Object.keys(v.votes).length), 0);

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

  /** Every sum of whole stored groups. */
  const unions = () => {
    const out: { members: number; votes: Record<string, number> }[] = [];
    for (let m = 1; m < 1 << groups.length; m++) {
      const votes: Record<string, number> = {};
      groups.forEach((g, i) => m & (1 << i) && Object.entries(g).forEach(([k, n]) => (votes[k] = (votes[k] ?? 0) + n)));
      out.push({ members: m, votes });
    }
    return out;
  };
  const same = (a: Record<string, number>, b: Record<string, number>) => [...new Set([...Object.keys(a), ...Object.keys(b)])].every((k) => (a[k] ?? 0) === (b[k] ?? 0));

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
    const allowed = unions();
    const overall = allowed[allowed.length - 1].votes;
    for (const v of vectors) {
      const ok = v.partial ? Object.entries(v.votes).every(([k, n]) => overall[k] === n) : allowed.some((u) => same(u.votes, v.votes));
      expect(ok, `${v.where} ${JSON.stringify(v.votes)}`).toBe(true);
    }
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
    const allowed = unions();
    // Which groups each published vector covers; then every sum and difference of them.
    const published = [...new Set(vectors.filter((v) => !v.partial).map((v) => allowed.find((u) => same(u.votes, v.votes))!.members))];
    expect(published.length).toBeGreaterThanOrEqual(4); // the overall numbers and three groups
    const reach = new Set<string>();
    const coverage = published.map((m) => groups.map((_g, i) => (m >> i) & 1));
    for (let i = 0; i < 3 ** coverage.length; i++) {
      const combined = groups.map((_g, j) => coverage.reduce((n, c, k) => n + ((Math.floor(i / 3 ** k) % 3) - 1) * c[j], 0));
      if (combined.every((x) => x === 0 || x === 1) && combined.includes(1)) reach.add(combined.join(""));
    }
    expect(reach.size).toBeGreaterThan(0);
    for (const r of reach) {
      const votes = groups.filter((_g, i) => r[i] === "1").reduce((n, g) => n + Object.values(g).reduce((a, b) => a + b, 0), 0);
      expect(votes).toBeGreaterThanOrEqual(5);
    }
  });
});
