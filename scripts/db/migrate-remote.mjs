#!/usr/bin/env node
// pnpm db:migrate:remote [--apply] [--rehearse-local]              WRITES with --apply; otherwise read-only
//
// Applies db/migrations to the Supabase project through the session-mode pooler, with the same runner core as
// the local command (lib/migrate.mjs) and never with db/local/roles.sql. Without --apply it reports what is
// applied and pending. Refused, before anything is written, when:
//   - the connected role is not postgres (0001 changes that role's default privileges and must own the tables);
//   - an API role is missing (not a Supabase project, or a rehearsal database without its roles);
//   - there is no bookkeeping table and schema public is not empty: something else lives there (step 12: stop
//     and report).
import { pathToFileURL } from "node:url";
import { migrationsDir } from "./lib/db.mjs";
import { appliedMigrations, bookkeepingExists, listMigrations, migrate, verifyApplied } from "./lib/migrate.mjs";
import { listPublicObjects } from "./lib/public-objects.mjs";
import { openRemote, readOnly, RefusedError, runRemoteCommand } from "./lib/remote-cli.mjs";
import { resolveRemoteDatabase } from "./lib/remote-env.mjs";

/**
 * @param {import("./lib/db.mjs").Adapter} db
 * @param {{ apply: boolean, say: (m: string) => void, migrations?: string }} o
 * @returns {Promise<{ applied: string[], pending: string[] }>}
 */
export async function migrateRemote(db, { apply, say, migrations = migrationsDir }) {
  const state = await readOnly(db, async () => {
    const [who] = await db.query(
      `SELECT current_user = 'postgres' AS is_postgres, current_setting('server_version') AS version,
              ARRAY(SELECT r FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r))::text[] AS missing`,
    );
    if (!who.is_postgres) throw new RefusedError("the connected role is not postgres");
    if (who.missing.length > 0) throw new RefusedError(`missing API role(s): ${who.missing.join(", ")}`);
    if (!(await bookkeepingExists(db))) {
      const foreign = await listPublicObjects(db);
      if (foreign.length > 0) {
        throw new RefusedError(`schema public is not empty and was not made by this runner: ${foreign.map((o) => `${o.kind} ${o.name}`).join(", ")}. Stop and report (plan step 12)`);
      }
    }
    const applied = await appliedMigrations(db);
    const pending = verifyApplied(/** @type {any} */ (applied), listMigrations(migrations));
    return { version: who.version, applied: applied.map((r) => r.filename), pending: pending.map((f) => f.name) };
  });
  say(`PostgreSQL ${state.version}; applied: ${state.applied.join(", ") || "none"}; pending: ${state.pending.join(", ") || "none"}`);
  if (!apply) {
    if (state.pending.length > 0) say("read-only run; add --apply to apply the pending migrations");
    return { applied: [], pending: state.pending };
  }
  const r = await migrate(db, { migrationsDir: migrations, log: say });
  say(`${r.applied.length} migration(s) applied`);
  return { applied: r.applied, pending: [] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runRemoteCommand("db:migrate:remote", { flags: ["apply"] }, async ({ opts, env, rehearse, say }) => {
    const db = await openRemote(resolveRemoteDatabase({ rehearse, env }).session);
    try {
      await migrateRemote(db, { apply: opts.apply === true, say });
    } finally {
      await db.close();
    }
    return 0;
  });
}
