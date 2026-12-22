// The "no application table through the publishable key" check (plan step 12), from both ends: the privileges of
// the API roles in the catalog, and real requests to the Data API.
import { keyHeaders } from "./remote-env.mjs";

/** @typedef {(name: string, ok: boolean, detail?: string) => void} Check */

/**
 * Every privilege the API roles effectively hold in schema public, PUBLIC and inherited grants included.
 * @param {{ query: (sql: string) => Promise<Record<string, any>[]> }} db
 * @returns {Promise<string[]>}
 */
export async function apiRolePrivileges(db) {
  const rows = await db.query(`
    WITH roles AS (SELECT oid, rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role')),
         rels AS (SELECT c.oid, c.relname, c.relkind FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace)
    SELECT r.rolname || ': ' || p || ' on table ' || c.relname AS held
      FROM roles r, rels c, unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
      WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND has_table_privilege(r.oid, c.oid, p)
    UNION ALL
    SELECT r.rolname || ': ' || p || ' on a column of ' || c.relname
      FROM roles r, rels c, unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) p
      WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND has_any_column_privilege(r.oid, c.oid, p) AND NOT has_table_privilege(r.oid, c.oid, p)
    UNION ALL
    SELECT r.rolname || ': ' || p || ' on sequence ' || c.relname
      FROM roles r, rels c, unnest(ARRAY['SELECT','USAGE','UPDATE']) p WHERE c.relkind = 'S' AND has_sequence_privilege(r.oid, c.oid, p)
    UNION ALL
    SELECT r.rolname || ': EXECUTE on function ' || f.proname
      FROM roles r, pg_proc f WHERE f.pronamespace = 'public'::regnamespace AND has_function_privilege(r.oid, f.oid, 'EXECUTE')
    UNION ALL
    SELECT r.rolname || ': CREATE on schema public' FROM roles r WHERE has_schema_privilege(r.oid, 'public', 'CREATE')
    ORDER BY 1`);
  return rows.map((r) => String(r.held));
}

/** Tables of public with a primary-key column. @param {{ query: (sql: string) => Promise<Record<string, any>[]> }} db */
export async function publicTables(db) {
  return /** @type {{ name: string, key: string | null }[]} */ (
    await db.query(`
      SELECT c.relname AS name, (SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
                                 WHERE i.indrelid = c.oid AND i.indisprimary) AS key
      FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') ORDER BY 1`)
  );
}

/**
 * Requests with the publishable key. Harmless even if one were allowed: the read asks for zero rows, and the
 * write is a DELETE of rows whose primary key is null, which matches none but needs the DELETE privilege.
 * A 5xx or 429 proves nothing and fails the check.
 * @param {{ url: string, key: string, tables: { name: string, key: string | null }[], check: Check }} o
 */
export async function checkDataApi({ url, key, tables, check }) {
  const call = async (/** @type {string} */ method, /** @type {string} */ p) => {
    const res = await fetch(`${url}${p}`, { method, headers: keyHeaders(key), signal: AbortSignal.timeout(20_000) });
    const code = await res.json().then((b) => (typeof b?.code === "string" ? ` ${b.code}` : ""), () => "");
    return { status: res.status, detail: `${res.status}${code}` };
  };
  // An invalid key would be refused everywhere and make every check below pass for the wrong reason.
  const valid = await call("GET", "/auth/v1/settings");
  check("the publishable key is accepted by the project", valid.status === 200, valid.detail);
  const refused = (/** @type {number} */ s) => s >= 400 && s < 500 && s !== 429;
  for (const t of tables) {
    const table = encodeURIComponent(t.name);
    const read = await call("GET", `/rest/v1/${table}?limit=0`);
    check(`read ${t.name} refused`, refused(read.status), read.detail);
    if (!t.key) {
      check(`write ${t.name} refused`, false, "no primary key to build a harmless request with");
      continue;
    }
    const write = await call("DELETE", `/rest/v1/${table}?${encodeURIComponent(t.key)}=is.null`);
    check(`write ${t.name} refused`, refused(write.status), write.detail);
  }
}
