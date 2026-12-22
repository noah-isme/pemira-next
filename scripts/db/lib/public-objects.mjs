// What schema public holds apart from extension members, in the order it can be dropped.

const notExtensionMember = (/** @type {string} */ classid, /** @type {string} */ oid) =>
  `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = '${classid}'::regclass AND d.objid = ${oid} AND d.deptype = 'e')`;

const SQL = `
  SELECT 1 AS step, CASE c.relkind WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'VIEW' END AS kind, format('%I.%I', n.nspname, c.relname) AS name, pg_get_userbyid(c.relowner) AS owner
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('v', 'm') AND ${notExtensionMember("pg_class", "c.oid")}
  UNION ALL
  SELECT 2, CASE c.relkind WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END, format('%I.%I', n.nspname, c.relname), pg_get_userbyid(c.relowner)
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'f') AND NOT c.relispartition AND ${notExtensionMember("pg_class", "c.oid")}
  UNION ALL
  SELECT 3, 'SEQUENCE', format('%I.%I', n.nspname, c.relname), pg_get_userbyid(c.relowner)
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'S' AND ${notExtensionMember("pg_class", "c.oid")}
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('a', 'i'))
  UNION ALL
  SELECT 4, CASE p.prokind WHEN 'a' THEN 'AGGREGATE' WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END,
         format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)), pg_get_userbyid(p.proowner)
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND ${notExtensionMember("pg_proc", "p.oid")}
  UNION ALL
  SELECT 5, CASE t.typtype WHEN 'd' THEN 'DOMAIN' ELSE 'TYPE' END, format('%I.%I', n.nspname, t.typname), pg_get_userbyid(t.typowner)
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace LEFT JOIN pg_class c ON c.oid = t.typrelid
    WHERE n.nspname = 'public' AND (t.typtype IN ('e', 'd', 'r') OR (t.typtype = 'c' AND c.relkind = 'c'))
      AND ${notExtensionMember("pg_type", "t.oid")}
  ORDER BY 1, 2, 3`;

/** @typedef {{ step: number, kind: string, name: string, owner: string }} PublicObject name is quoted and schema-qualified */

/** @param {{ query: (sql: string) => Promise<Record<string, any>[]> }} db @returns {Promise<PublicObject[]>} */
export async function listPublicObjects(db) {
  return (await db.query(SQL)).map((r) => ({ step: Number(r.step), kind: r.kind, name: r.name, owner: r.owner }));
}

/**
 * One DROP per kind naming every object of it, without CASCADE: foreign keys between the listed tables are no
 * obstacle, and anything outside `public` that depends on them makes the statement fail instead of vanishing.
 * @param {PublicObject[]} objects
 */
export function dropStatements(objects) {
  /** @type {Map<string, string[]>} */
  const byKind = new Map();
  for (const o of objects) byKind.set(o.kind, [...(byKind.get(o.kind) ?? []), o.name]);
  return [...byKind].map(([kind, names]) => `DROP ${kind} ${names.join(", ")} RESTRICT`);
}
