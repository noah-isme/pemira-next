// Catalog queries used by the schema tests. Everything is limited to schema public.

import type { Db } from "./helpers";

export interface Column {
  table: string;
  column: string;
  type: string;
  nullable: boolean;
  default: string | null;
}

export interface ForeignKey {
  name: string;
  table: string;
  columns: string[];
  refTable: string;
  refColumns: string[];
  /** a = no action, r = restrict, c = cascade, n = set null, d = set default */
  onDelete: string;
  deferrable: boolean;
  deferred: boolean;
}

export async function tables(db: Db): Promise<string[]> {
  const rows = await db.query<{ relname: string }>(
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY 1`,
  );
  return rows.map((r) => r.relname);
}

export async function columns(db: Db): Promise<Column[]> {
  const rows = await db.query<{ table: string; column: string; type: string; nullable: boolean; default: string | null }>(
    `SELECT c.relname AS "table", a.attname AS "column",
            format_type(a.atttypid, a.atttypmod) AS "type",
            NOT a.attnotnull AS nullable,
            pg_get_expr(d.adbin, d.adrelid) AS "default"
     FROM pg_attribute a
     JOIN pg_class c ON c.oid = a.attrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY 1, a.attnum`,
  );
  return rows;
}

export async function foreignKeys(db: Db): Promise<ForeignKey[]> {
  const rows = await db.query<{
    name: string;
    table: string;
    columns: string[] | string;
    reftable: string;
    refcolumns: string[] | string;
    ondelete: string;
    deferrable: boolean;
    deferred: boolean;
  }>(
    `SELECT con.conname AS name, c.relname AS "table", rc.relname AS reftable,
            ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(n, o)
                  JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.n ORDER BY k.o) AS columns,
            ARRAY(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY k(n, o)
                  JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.n ORDER BY k.o) AS refcolumns,
            con.confdeltype::text AS ondelete, con.condeferrable AS deferrable, con.condeferred AS deferred
     FROM pg_constraint con
     JOIN pg_class c ON c.oid = con.conrelid
     JOIN pg_class rc ON rc.oid = con.confrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE con.contype = 'f' AND n.nspname = 'public'
     ORDER BY 1`,
  );
  return rows.map((r) => ({
    name: r.name,
    table: r.table,
    columns: toArray(r.columns),
    refTable: r.reftable,
    refColumns: toArray(r.refcolumns),
    onDelete: r.ondelete,
    deferrable: r.deferrable,
    deferred: r.deferred,
  }));
}

function toArray(v: string[] | string): string[] {
  if (Array.isArray(v)) return v;
  // text[] literal fallback, e.g. "{election_id,tps_id}"
  return v.replace(/^\{|\}$/g, "").split(",").filter(Boolean);
}

// ---------------------------------------------------------------------------------------------
// Voter- and candidate-identifying columns
// ---------------------------------------------------------------------------------------------
//
// A column identifies a voter if
//   * it is the primary key of a table that is a person or account record (VOTER_SEED_TABLES), or
//   * its name is one of VOTER_COLUMN_NAMES, or
//   * it is part of a foreign key to a table that has a voter-identifying column (transitively).
// A column identifies a candidate under the same rules with CANDIDATE_SEED_TABLES and
// CANDIDATE_COLUMN_NAMES. Any reference to user_accounts counts as voter-identifying, because an
// account row may belong to a voter; the catalog cannot tell an admin's account from a voter's.

// auth_throttle has no foreign key, but its key column holds identifiers (NIM, account) and addresses.
export const VOTER_SEED_TABLES = ["voters", "user_accounts", "students", "lecturers", "staff_members", "auth_throttle"];
export const VOTER_COLUMN_NAMES = ["voter_id", "nim", "nidn", "nip", "username", "user_id", "account_id"];
export const CANDIDATE_SEED_TABLES = ["candidates"];
export const CANDIDATE_COLUMN_NAMES = ["candidate_id"];

export interface Identifying {
  voter: Map<string, Set<string>>; // table -> columns
  candidate: Map<string, Set<string>>;
}

export async function identifyingColumns(db: Db): Promise<Identifying> {
  const cols = await columns(db);
  const fks = await foreignKeys(db);
  const pks = await db.query<{ table: string; column: string }>(
    `SELECT c.relname AS "table", a.attname AS "column"
     FROM pg_constraint con
     JOIN pg_class c ON c.oid = con.conrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ANY (con.conkey)
     WHERE con.contype = 'p' AND n.nspname = 'public'`,
  );
  const side = (seedTables: string[], names: string[]) => {
    const marked = new Map<string, Set<string>>();
    const mark = (t: string, c: string) => {
      if (!marked.has(t)) marked.set(t, new Set());
      const s = marked.get(t)!;
      if (s.has(c)) return false;
      s.add(c);
      return true;
    };
    for (const pk of pks) if (seedTables.includes(pk.table)) mark(pk.table, pk.column);
    for (const c of cols) if (names.includes(c.column)) mark(c.table, c.column);
    let changed = true;
    while (changed) {
      changed = false;
      for (const fk of fks) {
        if (!marked.has(fk.refTable)) continue;
        for (const c of fk.columns) {
          // A composite key such as (election_id, tps_id) is identifying through its non-shared part only.
          if (c === "election_id") continue;
          if (mark(fk.table, c)) changed = true;
        }
      }
    }
    return marked;
  };
  return {
    voter: side(VOTER_SEED_TABLES, VOTER_COLUMN_NAMES),
    candidate: side(CANDIDATE_SEED_TABLES, CANDIDATE_COLUMN_NAMES),
  };
}

export function tablesWithBoth(ids: Identifying): string[] {
  return [...ids.voter.keys()].filter((t) => ids.candidate.has(t)).sort();
}
