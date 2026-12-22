// Catalog summary and comparison for the migration drift check (plan "Databases", migration drift check).
//
// One summary, normalised the same way for every pair of engines (PGlite = PostgreSQL 19, Docker = 17,
// Supabase = its version), limited to the `public` schema:
//   tables (kind, row-level security, owner, privileges), columns (type, nullability, default, identity,
//   generated, collation), constraints, indexes, triggers, functions (signature, language, volatility,
//   security definer, pinned settings, body digest, privileges), sequences, enums and domains, views,
//   policies, the schema's own privileges, default privileges, and installed extensions.
// Normalisation:
//   - NOT NULL: PostgreSQL 18+ also records NOT NULL as rows in pg_constraint (contype 'n'); 17 does not.
//     Those rows are dropped and nullability is taken from pg_attribute.attnotnull on every engine.
//   - Definition text (constraint, index, trigger, view definitions, defaults) has whitespace collapsed.
//   - An unset ACL (NULL) is replaced by the built-in default for the object's owner, so "never granted" and
//     "granted the defaults explicitly" compare equal; privileges are exploded into sorted (grantee, privilege,
//     grantable) triples.
//   - Privilege letters that exist on only one of the compared versions are compared only if both engines
//     know them (see PRIVILEGES_SINCE).
//   - Generated names that embed nothing version-specific are kept: names are part of the contract.
// The summary is a plain object { section: { key: canonical JSON string } } so a diff is a key/value walk.

const ws = (s) => (s == null ? s : String(s).replace(/\s+/g, " ").trim());

/** Table privileges introduced after PostgreSQL 16 (compared only when both engines have them). */
export const PRIVILEGES_SINCE = { MAINTAIN: 170000 };

/** @param {any[]} acl exploded acl rows @param {number} versionFloor lower of the two engines' versions */
function aclKey(acl, versionFloor) {
  return (acl ?? [])
    .filter((a) => !(a.privilege_type in PRIVILEGES_SINCE) || versionFloor >= PRIVILEGES_SINCE[a.privilege_type])
    .map((a) => `${a.grantee}:${a.privilege_type}${a.is_grantable ? "*" : ""}`)
    .sort()
    .join(",");
}

const ACL_SQL = (expr) => `coalesce((
  SELECT json_agg(json_build_object('grantee', CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END,
                                    'privilege_type', x.privilege_type, 'is_grantable', x.is_grantable))
  FROM aclexplode(${expr}) x), '[]'::json)`;

const QUERIES = {
  version: `SELECT current_setting('server_version_num')::int AS v, version() AS full`,
  relations: `
    SELECT c.relname, c.relkind::text AS relkind, c.relrowsecurity, c.relforcerowsecurity, pg_get_userbyid(c.relowner) AS owner,
           c.relpersistence::text AS relpersistence,
           ${ACL_SQL("coalesce(c.relacl, acldefault(CASE WHEN c.relkind = 'S' THEN 's'::\"char\" ELSE 'r'::\"char\" END, c.relowner))")} AS acl
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')`,
  columns: `
    SELECT c.relname, a.attname, a.attnum, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull,
           pg_get_expr(d.adbin, d.adrelid) AS default, a.attidentity::text AS identity, a.attgenerated::text AS generated,
           CASE WHEN a.attcollation <> 0 AND a.attcollation <> t.typcollation THEN co.collname END AS collation,
           ${ACL_SQL("a.attacl")} AS acl
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_type t ON t.oid = a.atttypid
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    LEFT JOIN pg_collation co ON co.oid = a.attcollation
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND a.attnum > 0 AND NOT a.attisdropped`,
  constraints: `
    SELECT c.relname, k.conname, k.contype::text AS contype, pg_get_constraintdef(k.oid, true) AS def,
           k.condeferrable, k.condeferred, k.convalidated
    FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND k.contype <> 'n'`,
  indexes: `SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'`,
  triggers: `
    SELECT c.relname, t.tgname, pg_get_triggerdef(t.oid, true) AS def, t.tgenabled::text AS enabled
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND NOT t.tgisinternal`,
  functions: `
    SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args, pg_get_function_result(p.oid) AS result,
           p.prokind::text AS kind, l.lanname, p.provolatile::text AS volatility, p.prosecdef, p.proleakproof, p.proisstrict,
           p.proconfig, md5(regexp_replace(p.prosrc, '\\s+', ' ', 'g')) AS body_md5, pg_get_userbyid(p.proowner) AS owner,
           ${ACL_SQL("coalesce(p.proacl, acldefault('f'::\"char\", p.proowner))")} AS acl
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
    WHERE n.nspname = 'public'`,
  sequences: `
    SELECT sequencename, data_type::text AS data_type, start_value::text AS start_value, increment_by::text AS increment_by,
           min_value::text AS min_value, max_value::text AS max_value, cycle
    FROM pg_sequences WHERE schemaname = 'public'`,
  enums: `
    SELECT t.typname, array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace JOIN pg_enum e ON e.enumtypid = t.oid
    WHERE n.nspname = 'public' GROUP BY t.typname`,
  domains: `
    SELECT t.typname, format_type(t.typbasetype, t.typtypmod) AS base, t.typnotnull, t.typdefault,
           coalesce((SELECT array_agg(pg_get_constraintdef(k.oid, true) ORDER BY k.conname) FROM pg_constraint k WHERE k.contypid = t.oid AND k.contype <> 'n'), '{}') AS checks
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typtype = 'd'`,
  views: `
    SELECT c.relname, pg_get_viewdef(c.oid, true) AS def
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('v', 'm')`,
  policies: `
    SELECT tablename, policyname, permissive, roles::text[] AS roles, cmd, qual, with_check
    FROM pg_policies WHERE schemaname = 'public'`,
  schema: `
    SELECT pg_get_userbyid(n.nspowner) AS owner,
           ${ACL_SQL("coalesce(n.nspacl, acldefault('n'::\"char\", n.nspowner))")} AS acl
    FROM pg_namespace n WHERE n.nspname = 'public'`,
  defaultPrivileges: `
    SELECT pg_get_userbyid(d.defaclrole) AS role, coalesce(n.nspname, '(all schemas)') AS schema, d.defaclobjtype::text AS objtype,
           ${ACL_SQL("d.defaclacl")} AS acl
    FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
    WHERE n.nspname IS NULL OR n.nspname = 'public'`,
  extensions: `SELECT e.extname, n.nspname AS schema FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace`,
};

/**
 * Reads the raw catalog rows.
 * @param {{ query: (sql: string) => Promise<Record<string, any>[]> }} db
 */
export async function readCatalog(db) {
  /** @type {Record<string, Record<string, any>[]>} */
  const raw = {};
  for (const [k, sql] of Object.entries(QUERIES)) raw[k] = await db.query(sql);
  return raw;
}

const parseJson = (v) => (typeof v === "string" ? JSON.parse(v) : v);

/**
 * Builds the normalised summary from raw rows.
 * @param {Record<string, Record<string, any>[]>} raw
 * @param {number} versionFloor the lower server_version_num of the engines being compared
 */
export function summarize(raw, versionFloor) {
  /** @type {Record<string, Record<string, string>>} */
  const s = {};
  const put = (section, key, value) => {
    (s[section] ??= {})[key] = JSON.stringify(value);
  };
  for (const r of raw.relations) {
    put("tables", r.relname, {
      kind: r.relkind, rls: r.relrowsecurity, forceRls: r.relforcerowsecurity, owner: r.owner, persistence: r.relpersistence,
    });
    put("privileges", `table ${r.relname}`, aclKey(parseJson(r.acl), versionFloor));
  }
  for (const r of raw.columns) {
    put("columns", `${r.relname}.${r.attname}`, {
      position: Number(r.attnum), type: r.type, notNull: r.attnotnull, default: ws(r.default), identity: r.identity || "",
      generated: r.generated || "", collation: r.collation ?? null,
    });
    const colAcl = aclKey(parseJson(r.acl), versionFloor);
    if (colAcl) put("privileges", `column ${r.relname}.${r.attname}`, colAcl);
  }
  for (const r of raw.constraints) {
    put("constraints", `${r.relname}.${r.conname}`, {
      type: r.contype, def: ws(r.def), deferrable: r.condeferrable, deferred: r.condeferred, validated: r.convalidated,
    });
  }
  for (const r of raw.indexes) put("indexes", `${r.tablename}.${r.indexname}`, ws(r.indexdef));
  for (const r of raw.triggers) put("triggers", `${r.relname}.${r.tgname}`, { def: ws(r.def), enabled: r.enabled });
  for (const r of raw.functions) {
    const key = `${r.proname}(${r.args})`;
    put("functions", key, {
      result: r.result, kind: r.kind, language: r.lanname, volatility: r.volatility, securityDefiner: r.prosecdef,
      leakproof: r.proleakproof, strict: r.proisstrict, config: [...(r.proconfig ?? [])].sort(), body: r.body_md5, owner: r.owner,
    });
    put("privileges", `function ${key}`, aclKey(parseJson(r.acl), versionFloor));
  }
  for (const r of raw.sequences) {
    put("sequences", r.sequencename, {
      type: r.data_type, start: r.start_value, increment: r.increment_by, min: r.min_value, max: r.max_value, cycle: r.cycle,
    });
  }
  for (const r of raw.enums) put("types", `enum ${r.typname}`, r.labels);
  for (const r of raw.domains) put("types", `domain ${r.typname}`, { base: r.base, notNull: r.typnotnull, default: ws(r.typdefault), checks: (r.checks ?? []).map(ws) });
  for (const r of raw.views) put("views", r.relname, ws(r.def));
  for (const r of raw.policies) {
    put("policies", `${r.tablename}.${r.policyname}`, {
      permissive: r.permissive, roles: [...(r.roles ?? [])].sort(), cmd: r.cmd, qual: ws(r.qual), withCheck: ws(r.with_check),
    });
  }
  for (const r of raw.schema) {
    put("schema", "public owner", r.owner);
    put("privileges", "schema public", aclKey(parseJson(r.acl), versionFloor));
  }
  for (const r of raw.defaultPrivileges) put("defaultPrivileges", `${r.role} in ${r.schema} on ${r.objtype}`, aclKey(parseJson(r.acl), versionFloor));
  for (const r of raw.extensions) put("extensions", r.extname, true);
  return s;
}

/**
 * @param {Record<string, Record<string, string>>} a
 * @param {Record<string, Record<string, string>>} b
 * @returns {{ section: string, key: string, a: string | undefined, b: string | undefined }[]}
 */
export function diffSummaries(a, b) {
  const out = [];
  for (const section of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
    const A = a[section] ?? {};
    const B = b[section] ?? {};
    for (const key of [...new Set([...Object.keys(A), ...Object.keys(B)])].sort()) {
      if (A[key] !== B[key]) out.push({ section, key, a: A[key], b: B[key] });
    }
  }
  return out;
}

/**
 * Compares two databases. Returns the differences and both versions.
 * publicOnly (the Supabase comparison) leaves out extensions installed in other schemas, which the platform provides.
 * @param {{ query: Function }} dbA @param {{ query: Function }} dbB @param {{ publicOnly?: boolean }} [opts]
 */
export async function compareDatabases(dbA, dbB, { publicOnly = false } = {}) {
  const [rawA, rawB] = [await readCatalog(dbA), await readCatalog(dbB)];
  if (publicOnly) for (const raw of [rawA, rawB]) raw.extensions = raw.extensions.filter((e) => e.schema === "public");
  const vA = Number(rawA.version[0].v);
  const vB = Number(rawB.version[0].v);
  const floor = Math.min(vA, vB);
  const diffs = diffSummaries(summarize(rawA, floor), summarize(rawB, floor));
  return { diffs, versions: { a: rawA.version[0].full, b: rawB.version[0].full, aNum: vA, bNum: vB } };
}
