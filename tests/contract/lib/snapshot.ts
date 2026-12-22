/**
 * Table snapshot for write parity (plan step 3, Verification 2).
 *
 *   DATABASE_URL=... pnpm exec tsx tests/contract/snapshot.ts [out.json]
 *
 * Dumps, for every table the Go API writes to, the row count and every column
 * (bytea columns as `md5:<md5 in dotted groups>:<length>`, so media written to the database is compared
 * byte-exactly without dumping it). Rows are ordered by `id` where the table has one,
 * otherwise by their JSON text. The result is normalized with the same masking as
 * responses (fresh id map), so two runs on freshly seeded databases compare equal.
 *
 * Uses the `psql` client binary; no Node database driver is needed.
 */
import { execFileSync } from "node:child_process";
import { IdMap, normalizeValue } from "./normalize";

/**
 * Every table named in an INSERT/UPDATE/DELETE in pemira-api/internal (grep of the Go
 * SQL, excluding dead code and tests). `tps_panitia`, `audit_logs` and
 * `voter_election_status` are written by code but exist in no schema (plan defect 5);
 * they are reported as missing rather than failing the snapshot.
 */
export const WRITE_TARGET_TABLES = [
  "app_settings",
  "branding_files",
  "branding_settings",
  "candidate_media",
  "candidate_qr_codes",
  "candidates",
  "election_voters",
  "elections",
  "lecturers",
  "staff_members",
  "students",
  "tps",
  "tps_ballot_scans",
  "tps_checkins",
  "tps_qr",
  "user_accounts",
  "user_sessions",
  "vote_stats",
  "vote_tokens",
  "voter_status",
  "voter_tps_qr",
  "voters",
  "votes",
  "tps_panitia",
  "audit_logs",
  "voter_election_status",
] as const;

export interface TableSnapshot {
  table: string;
  schema: string | null;
  count: number | null;
  rows: unknown[];
  /**
   * Column names of the table as recorded. Older recordings (the frozen Go goldens) have none; the comparer
   * then takes the keys of the rows.
   */
  columns?: string[];
}

export function psql(url: string, sql: string): string {
  return execFileSync("psql", [url, "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-c", sql], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
}

/** Resolve a table the way the Go API does (search_path myschema, public). */
const resolveSchemaSql = (table: string) =>
  `SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     WHERE c.relname='${table}' AND c.relkind IN ('r','p') AND n.nspname IN ('myschema','public')
     ORDER BY array_position(ARRAY['myschema','public'], n.nspname::text) LIMIT 1`;

const columnsSql = (schema: string, table: string) =>
  `SELECT column_name || '|' || data_type FROM information_schema.columns
       WHERE table_schema='${schema}' AND table_name='${table}' ORDER BY ordinal_position`;

function rowsSql(schema: string, table: string, cols: { name: string; type: string }[]): string {
  const select = cols
    .map((c) =>
      c.type === "bytea"
        ? // md5 split into dotted 4-char groups so the token masks of the normalizer leave it intact
          `CASE WHEN "${c.name}" IS NULL THEN NULL ELSE 'md5:' || rtrim(regexp_replace(md5("${c.name}"), '(....)', '\\1.', 'g'), '.') || ':' || octet_length("${c.name}") END AS "${c.name}"`
        : `"${c.name}"`,
    )
    .join(", ");
  const hasId = cols.some((c) => c.name === "id");
  const order = hasId ? `t."id"` : `row_to_json(t)::text`;
  return `SELECT json_build_object('count', count(*), 'rows', coalesce(json_agg(row_to_json(t) ORDER BY ${order}), '[]'::json))::text
       FROM (SELECT ${select} FROM "${schema}"."${table}") t`;
}

function parseColumns(lines: string[]): { name: string; type: string }[] {
  return lines.filter(Boolean).map((l) => {
    const [name, type] = l.split("|");
    return { name, type };
  });
}

function tableSnapshot(table: string, schema: string, cols: { name: string; type: string }[], json: string): TableSnapshot {
  const parsed = JSON.parse(json) as { count: number; rows: unknown[] };
  return { table, schema, count: parsed.count, rows: parsed.rows, columns: cols.map((c) => c.name) };
}

const psqlLines = (url: string, sql: string) => psql(url, sql).trim().split("\n").filter((l) => l !== "");

export function snapshotTables(url: string, tables: readonly string[] = WRITE_TARGET_TABLES): TableSnapshot[] {
  const result: TableSnapshot[] = [];
  for (const table of tables) {
    const schema = psqlLines(url, resolveSchemaSql(table))[0]?.trim() || null;
    if (!schema) {
      result.push({ table, schema: null, count: null, rows: [] });
      continue;
    }
    const cols = parseColumns(psqlLines(url, columnsSql(schema, table)));
    result.push(tableSnapshot(table, schema, cols, psql(url, rowsSql(schema, table, cols)).trim()));
  }
  return result;
}

/**
 * The same snapshot through an async driver (`queryText` answers the first column of every row as text), for a
 * database served from the test's own process (PGlite), which a synchronous psql child would deadlock.
 */
export async function snapshotTablesAsync(
  queryText: (sql: string) => Promise<string[]>,
  tables: readonly string[] = WRITE_TARGET_TABLES,
): Promise<TableSnapshot[]> {
  const result: TableSnapshot[] = [];
  for (const table of tables) {
    const schema = (await queryText(resolveSchemaSql(table)))[0]?.trim() || null;
    if (!schema) {
      result.push({ table, schema: null, count: null, rows: [] });
      continue;
    }
    const cols = parseColumns(await queryText(columnsSql(schema, table)));
    result.push(tableSnapshot(table, schema, cols, (await queryText(rowsSql(schema, table, cols)))[0]));
  }
  return result;
}

/** Normalize a snapshot (fresh id map, same masks as responses). */
export function normalizeSnapshot(snap: TableSnapshot[], origins: string[] = []): TableSnapshot[] {
  const ids = new IdMap();
  return snap.map((t) => ({ ...t, rows: t.rows.map((r) => normalizeValue(r, { ids, origins })) }));
}
