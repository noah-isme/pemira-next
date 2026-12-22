/**
 * Which seeded ids do the frozen goldens reference, and does the target seed have each of them?
 *
 *   DATABASE_URL=postgres://...local... pnpm exec tsx tests/contract/seed/golden-ids.ts   (a seeded database)
 *
 * Seeded ids are the numbers below GENERATED_ID_MIN (1000) that the normalizer keeps verbatim. They are read
 * from three places of every golden step:
 * - the request path, by aligning it with the route template (`{electionID}` -> elections, ...) and its
 *   query string (`election_id=1`, `voter_id=3`, ...);
 * - foreign-key-named keys of the response body (`election_id`, `voter_id`, `tps_id`, ...);
 * - `id` keys of the response body, resolved to a table by the object's other keys (a `nim` means a voter,
 *   `username` an account, ...) or, for the master-data lists, by the route.
 * An `id` that no rule resolves is reported as unresolved and fails the check, so a new golden shape needs a
 * rule rather than being skipped silently. Tables dropped by the target schema are listed in DROPPED.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { GENERATED_ID_MIN } from "../lib/normalize";
import type { RecordedStep } from "../lib/types";

/**
 * `absent`: an id that appears only in the path of steps answered 404 (deliberate probes such as
 * `admin.elections.get.missing` with id 999). The target seed must not have such a row either.
 */
export type IdRef = { table: string; id: number; source: string; expect?: "absent" };

const PARAM_TABLE: Record<string, string> = {
  electionID: "elections",
  candidateID: "candidates",
  tpsID: "tps",
  voterID: "voters",
  userID: "user_accounts",
  checkinID: "tps_checkins",
};

const KEY_TABLE: Record<string, string> = {
  election_id: "elections",
  active_election_id: "elections",
  default_election_id: "elections",
  electionId: "elections",
  candidate_id: "candidates",
  candidateId: "candidates",
  tps_id: "tps",
  tpsId: "tps",
  voter_id: "voters",
  voterId: "voters",
  election_voter_id: "election_voters",
  user_id: "user_accounts",
  account_id: "user_accounts",
  faculty_id: "faculties",
  study_program_id: "study_programs",
  lecturer_id: "lecturers",
  staff_id: "staff_members",
  student_id: "students",
  checkin_id: "tps_checkins",
  qr_id: "tps_qr",
};

/** Oracle tables the target schema does not have (C4, C5): a reference to them is not a seed requirement. */
export const DROPPED = new Set(["vote_tokens", "vote_stats", "candidate_qr_codes", "tps_ballot_scans"]);

const MASTER_ROUTES: Record<string, string> = {
  "/master/faculties": "faculties",
  "/master/study-programs": "study_programs",
  "/master/lecturer-units": "lecturer_units",
  "/master/lecturer-positions": "lecturer_positions",
  "/master/staff-units": "staff_units",
  "/master/staff-positions": "staff_positions",
};

/** Table of an object's own `id`, from its sibling keys (and the route for master data). */
export function tableOfObject(keys: Set<string>, route: string): string | null {
  const has = (k: string) => keys.has(k);
  if (MASTER_ROUTES[route]) return MASTER_ROUTES[route];
  if (has("username")) return "user_accounts";
  if (has("nim")) return "voters";
  if (has("number") && (has("photo_url") || has("vision") || has("short_bio"))) return "candidates";
  if (has("qr_token") && !has("number")) return "tps_qr";
  if (has("location") || has("has_active_qr")) return "tps";
  if (has("slug") || has("phases") || has("academic_year")) return "elections";
  if (has("faculty_id") && has("level")) return "study_programs";
  if (has("code") && has("name") && keys.size === 3 && /tps/i.test(route)) return "tps";
  return null;
}

export function collectRefs(steps: RecordedStep[]): { refs: IdRef[]; unresolved: { source: string; keys: string[] }[] } {
  const refs: IdRef[] = [];
  const unresolved: { source: string; keys: string[] }[] = [];
  const seeded = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0 && v < GENERATED_ID_MIN;

  for (const s of steps) {
    // path parameters
    const [pathOnly, qs] = s.path.split("?", 2);
    const tpl = s.route.split("/");
    const seg = pathOnly.split("/");
    tpl.forEach((t, i) => {
      const m = /^\{(\w+)\}$/.exec(t);
      if (!m || !PARAM_TABLE[m[1]] || !/^\d+$/.test(seg[i] ?? "")) return;
      const id = Number(seg[i]);
      if (seeded(id)) refs.push({ table: PARAM_TABLE[m[1]], id, source: `${s.id} path {${m[1]}}`, ...(s.status === 404 ? { expect: "absent" as const } : {}) });
    });
    // query parameters
    for (const [k, v] of new URLSearchParams(qs ?? "")) {
      if (KEY_TABLE[k] && /^\d+$/.test(v) && seeded(Number(v))) refs.push({ table: KEY_TABLE[k], id: Number(v), source: `${s.id} query ${k}` });
    }
    // body
    const walk = (v: unknown, where: string) => {
      if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${where}[${i}]`));
      if (!v || typeof v !== "object") return;
      const o = v as Record<string, unknown>;
      const keys = new Set(Object.keys(o));
      for (const [k, x] of Object.entries(o)) {
        if (k === "id" && seeded(x)) {
          const table = tableOfObject(keys, s.route);
          if (table) refs.push({ table, id: x, source: `${s.id} ${where}.id` });
          else unresolved.push({ source: `${s.id} ${where}.id`, keys: [...keys].sort() });
        } else if (KEY_TABLE[k] && seeded(x)) {
          refs.push({ table: KEY_TABLE[k], id: x, source: `${s.id} ${where}.${k}` });
        } else if (KEY_TABLE[k] && Array.isArray(x)) {
          x.filter(seeded).forEach((id) => refs.push({ table: KEY_TABLE[k], id, source: `${s.id} ${where}.${k}[]` }));
        }
        walk(x, `${where}.${k}`);
      }
    };
    walk(s.body, "$");
  }
  return { refs, unresolved };
}

export function readGoldenSteps(dir: string): RecordedStep[] {
  return readdirSync(join(dir, "steps"))
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, "steps", f), "utf8")) as RecordedStep);
}

/** Unique (table, id) pairs; a pair is `absent` only if every reference to it is (any other use means present). */
export function uniqueRefs(refs: IdRef[]): IdRef[] {
  const m = new Map<string, IdRef>();
  for (const r of refs) {
    const k = `${r.table}:${r.id}`;
    const prev = m.get(k);
    if (!prev) m.set(k, r);
    else if (prev.expect === "absent" && r.expect !== "absent") m.set(k, r);
  }
  return [...m.values()].sort((a, b) => a.table.localeCompare(b.table) || a.id - b.id);
}

export type Queryable = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> };

/** The references the database does not satisfy (a row missing, or present where the goldens need it absent). */
export async function missingInDatabase(db: Queryable, refs: IdRef[]): Promise<IdRef[]> {
  const missing: IdRef[] = [];
  const byTable = new Map<string, IdRef[]>();
  for (const r of uniqueRefs(refs)) {
    if (DROPPED.has(r.table)) continue;
    byTable.set(r.table, [...(byTable.get(r.table) ?? []), r]);
  }
  for (const [table, rs] of byTable) {
    if (!/^[a-z_]+$/.test(table)) throw new Error(`bad table name ${table}`);
    const found = await db.query(`SELECT id FROM public.${table} WHERE id = ANY($1::bigint[])`, [rs.map((r) => r.id)]);
    const have = new Set(found.rows.map((r) => Number(r.id)));
    for (const r of rs) if (have.has(r.id) === (r.expect === "absent")) missing.push(r);
  }
  return missing;
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL (a local, seeded database) is required");
  const h = new URL(url).hostname;
  if (!["127.0.0.1", "localhost", "::1"].includes(h)) throw new Error(`DATABASE_URL must be local, got ${h}`);
  const { default: pg } = await import("pg");
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    const { refs, unresolved } = collectRefs(readGoldenSteps(join(__dirname, "../golden")));
    const unique = uniqueRefs(refs);
    const missing = await missingInDatabase(c, refs);
    const perTable = new Map<string, number[]>();
    for (const r of unique) perTable.set(r.table, [...(perTable.get(r.table) ?? []), r.id]);
    for (const [t, ids] of perTable) process.stdout.write(`${t.padEnd(20)} ${DROPPED.has(t) ? "(dropped table) " : ""}${ids.join(",")}\n`);
    const absent = unique.filter((r) => r.expect === "absent");
    if (absent.length) process.stdout.write(`must be absent (404 probes): ${absent.map((r) => `${r.table}:${r.id}`).join(", ")}\n`);
    process.stdout.write(`${refs.length} references, ${unique.length} distinct seeded ids, ${unresolved.length} unresolved, ${missing.length} not satisfied by the database\n`);
    for (const u of unresolved) process.stdout.write(`UNRESOLVED ${u.source} keys=${u.keys.join(",")}\n`);
    for (const m of missing) process.stdout.write(`${m.expect === "absent" ? "UNEXPECTED" : "MISSING"} ${m.table} id=${m.id} (first referenced by ${m.source})\n`);
    if (missing.length || unresolved.length) process.exitCode = 1;
  } finally {
    await c.end();
  }
}

if (process.argv[1] && /golden-ids\.ts$/.test(process.argv[1])) {
  main().catch((e: unknown) => {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
}
