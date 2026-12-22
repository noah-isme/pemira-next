#!/usr/bin/env node
// pnpm db:inspect:remote [--rehearse-local]                          read-only
//
// The inspection that precedes every write of plan step 12, as Markdown to keep in docs/supabase-setup.md:
// PostgreSQL version, every non-system schema with its tables and row counts, the other objects of public, every
// bucket with its visibility and object count, and the grants and default privileges of public. Names and
// counts only: no row content is ever selected. Everything runs in one READ ONLY transaction.
// Exit 0: only Supabase's own objects and, once a migration is applied, this app's. 3: something else exists; stop and report before any write.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { projectRoot } from "./lib/db.mjs";
import { bookkeepingExists } from "./lib/migrate.mjs";
import { listPublicObjects } from "./lib/public-objects.mjs";
import { openRemote, readOnly, runRemoteCommand } from "./lib/remote-cli.mjs";
import { resolveRemoteDatabase } from "./lib/remote-env.mjs";

/** Schemas Supabase creates and manages itself. Anything else besides `public` is somebody's. */
export const PLATFORM_SCHEMAS = [
  "_analytics", "_realtime", "_supavisor", "auth", "cron", "extensions", "graphql", "graphql_public", "net", "pgbouncer", "pgmq", "pgsodium",
  "pgsodium_masks", "realtime", "storage", "supabase_functions", "supabase_migrations", "vault",
];

/** @param {Record<string, string | undefined>} env @returns {string[]} */
export function configuredBuckets(env) {
  const cfg = JSON.parse(fs.readFileSync(path.join(projectRoot, "db/storage/buckets.json"), "utf8"));
  return Object.values(cfg.buckets).map((/** @type {any} */ b) => env[b.env]?.trim() || b.default);
}

const ACL = (/** @type {string} */ expr) => `(SELECT string_agg(g || '=' || p, ' ' ORDER BY g) FROM (
  SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END AS g, string_agg(x.privilege_type, ',' ORDER BY x.privilege_type) AS p
  FROM aclexplode(${expr}) x GROUP BY 1) y)`;

/**
 * @param {import("./lib/db.mjs").Adapter} db
 * @param {{ ownBuckets: string[] }} o
 * @returns {Promise<{ markdown: string, unexpected: string[] }>}
 */
export async function inspectRemote(db, { ownBuckets }) {
  return readOnly(db, async () => {
    /** @type {string[]} */
    const out = [];
    /** @type {string[]} */
    const unexpected = [];
    const [v] = await db.query("SELECT current_setting('server_version') AS version");
    out.push(`PostgreSQL version: ${v.version}`, "");

    const migrated = await bookkeepingExists(db);
    const schemas = (await db.query("SELECT nspname AS name FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema' ORDER BY 1")).map((r) => String(r.name));
    out.push("| Schema | Owner | Table | Rows |", "|---|---|---|---|");
    for (const s of schemas) {
      const owner = s === "public" ? (migrated ? "this app" : "public") : PLATFORM_SCHEMAS.includes(s) ? "Supabase" : "UNEXPECTED";
      if (owner === "UNEXPECTED") unexpected.push(`schema ${s}`);
      const tables = await db.query(
        `SELECT c.relname AS name, format('%I.%I', n.nspname, c.relname) AS q, c.relkind = 'f' AS is_foreign,
                has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, 'SELECT') AS readable
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'f') AND NOT c.relispartition ORDER BY 1`,
        [s],
      );
      if (tables.length === 0) out.push(`| ${s} | ${owner} | (no tables) | |`);
      for (const t of tables) {
        const rows = t.is_foreign ? "foreign table, not counted" : !t.readable ? "no permission" : (await db.query(`SELECT count(*) AS n FROM ${t.q}`))[0].n;
        out.push(`| ${s} | ${owner} | ${t.name} | ${rows} |`);
      }
    }

    const objects = await listPublicObjects(db);
    if (!migrated) unexpected.push(...objects.map((o) => `${o.kind} ${o.name}`));
    /** @type {Record<string, number>} */
    const byKind = {};
    for (const o of objects) byKind[o.kind] = (byKind[o.kind] ?? 0) + 1;
    out.push("", `Objects in public (without extension members): ${Object.entries(byKind).map(([k, n]) => `${n} ${k}`).join(", ") || "none"}`);

    out.push("", "| Bucket | Visibility | Objects |", "|---|---|---|");
    const [st] = await db.query("SELECT to_regclass('storage.buckets') IS NOT NULL AND to_regclass('storage.objects') IS NOT NULL AS present");
    const buckets = st.present
      ? await db.query("SELECT b.id AS name, b.public, (SELECT count(*) FROM storage.objects o WHERE o.bucket_id = b.id) AS n FROM storage.buckets b ORDER BY 1")
      : [];
    if (buckets.length === 0) out.push("| (none) | | |");
    for (const b of buckets) {
      out.push(`| ${b.name} | ${b.public ? "public" : "private"} | ${b.n} |`);
      // Before the first migration nothing here is ours: a bucket is left over from something else, whatever its name.
      if (!migrated || !ownBuckets.includes(b.name)) unexpected.push(`bucket ${b.name}`);
    }

    const [acl] = await db.query(`SELECT pg_get_userbyid(n.nspowner) AS owner, ${ACL("coalesce(n.nspacl, acldefault('n', n.nspowner))")} AS acl FROM pg_namespace n WHERE n.nspname = 'public'`);
    out.push("", `Schema public: owner ${acl.owner}; ${acl.acl ?? "no grants"}`);
    out.push("", "| Default privileges of | In schema | On | Granted |", "|---|---|---|---|");
    const defaults = await db.query(
      `SELECT pg_get_userbyid(d.defaclrole) AS role, coalesce(n.nspname, '(all schemas)') AS schema,
              CASE d.defaclobjtype WHEN 'r' THEN 'tables' WHEN 'S' THEN 'sequences' WHEN 'f' THEN 'functions' WHEN 'T' THEN 'types' ELSE d.defaclobjtype::text END AS on_what,
              ${ACL("d.defaclacl")} AS acl
       FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace WHERE n.nspname IS NULL OR n.nspname = 'public' ORDER BY 1, 2, 3`,
    );
    if (defaults.length === 0) out.push("| (none set) | | | |");
    for (const d of defaults) out.push(`| ${d.role} | ${d.schema} | ${d.on_what} | ${d.acl ?? "nothing"} |`);
    return { markdown: out.join("\n"), unexpected };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runRemoteCommand("db:inspect:remote", {}, async ({ env, rehearse, say }) => {
    const db = await openRemote(resolveRemoteDatabase({ rehearse, env }).session);
    try {
      const { markdown, unexpected } = await inspectRemote(db, { ownBuckets: configuredBuckets(env) });
      console.log(`\n${markdown}\n`);
      if (unexpected.length === 0) {
        say("only Supabase's own objects and this app's");
        return 0;
      }
      say(`STOP: not Supabase's and not this app's: ${unexpected.join(", ")}. Report before any write (plan step 12)`);
      return 3;
    } finally {
      await db.close();
    }
  });
}
