#!/usr/bin/env node
// pnpm db:reset:remote [--destroy-votes] [--rehearse-local]        WRITES (destroys schema public)
//
// Drops everything in schema public of the Supabase project and applies db/migrations again. In this order:
//   1. read-only: refuse a database this app's runner did not make (no bookkeeping table, or an object in public
//      not owned by postgres; no flag lifts this); list what would be dropped, with row counts; apply the voting rules
//      (lib/voting-guard.mjs: any vote row, any election with voting open), which only --destroy-votes, the second
//      explicit flag, lifts;
//   2. the confirmation phrase must be typed in a terminal (a different one with --destroy-votes);
//   3. one transaction: lock elections and votes, apply every refusal rule again (voting may have opened while the
//      prompt waited), check that the list is still the one shown, drop;
//   4. the migrations, without db/local/roles.sql.
// Other schemas, Storage buckets and their objects, and the default privileges set by 0001 are not touched.
import { pathToFileURL } from "node:url";
import { migrationsDir } from "./lib/db.mjs";
import { bookkeepingExists, migrate } from "./lib/migrate.mjs";
import { dropStatements, listPublicObjects } from "./lib/public-objects.mjs";
import { askPhrase, openRemote, readOnly, RefusedError, runRemoteCommand } from "./lib/remote-cli.mjs";
import { resolveRemoteDatabase } from "./lib/remote-env.mjs";
import { assertNoVoting } from "./lib/voting-guard.mjs";

export const PHRASE = "reset the remote database";
export const PHRASE_DESTROY_VOTES = "destroy the votes and reset the remote database";

const HINT = "--destroy-votes lifts this, and destroys them";

/**
 * Refuses a database that is not this app's. Never lifted: what the runner did not make is not ours to drop.
 * @param {import("./lib/db.mjs").Adapter} db
 * @param {import("./lib/public-objects.mjs").PublicObject[]} objects
 */
async function assertOurs(db, objects) {
  if (!(await bookkeepingExists(db))) {
    throw new RefusedError("will not reset the database: it has no migration bookkeeping table, so schema public was not made by this app. If public is empty, use pnpm db:migrate:remote");
  }
  const foreign = objects.filter((o) => o.owner !== "postgres");
  if (foreign.length > 0) {
    throw new RefusedError(`will not reset the database: not owned by postgres: ${foreign.map((o) => `${o.kind} ${o.name}`).join(", ")}`);
  }
}

/**
 * @param {import("./lib/db.mjs").Adapter} db
 * @param {{ destroyVotes?: boolean, ask: (phrase: string) => Promise<string>, say: (m: string) => void, migrations?: string }} o
 */
export async function resetRemote(db, { destroyVotes = false, ask, say, migrations = migrationsDir }) {
  const guard = { what: "reset the database", override: destroyVotes, hint: HINT };
  const shown = await readOnly(db, async () => {
    const objects = await listPublicObjects(db);
    await assertOurs(db, objects);
    say(`this will drop ${objects.length} object(s) in schema public:`);
    for (const o of objects) {
      const rows = o.kind === "TABLE" ? ` (${(await db.query(`SELECT count(*) AS n FROM ${o.name}`))[0].n} rows)` : "";
      say(`  ${o.kind} ${o.name}${rows}`);
    }
    for (const r of await assertNoVoting(db, guard)) say(`WARNING, lifted by --destroy-votes: ${r}`);
    return objects;
  });

  const phrase = destroyVotes ? PHRASE_DESTROY_VOTES : PHRASE;
  if ((await ask(phrase)).trim() !== phrase) throw new RefusedError("the confirmation phrase was not typed; nothing was changed");

  await db.exec("BEGIN");
  try {
    await db.exec("SET LOCAL lock_timeout = '10s'");
    const names = shown.map((o) => o.name).filter((n) => n === "public.elections" || n === "public.votes");
    if (names.length > 0) await db.exec(`LOCK TABLE ${names.join(", ")} IN ACCESS EXCLUSIVE MODE`);
    const now = await listPublicObjects(db);
    await assertOurs(db, now);
    await assertNoVoting(db, guard);
    if (JSON.stringify(now) !== JSON.stringify(shown)) {
      throw new RefusedError("schema public changed while the prompt waited; nothing was changed");
    }
    for (const sql of dropStatements(shown)) await db.exec(sql);
    await db.exec("COMMIT");
  } catch (e) {
    await db.exec("ROLLBACK").catch(() => {});
    throw e;
  }
  say(`dropped ${shown.length} object(s)`);
  try {
    const r = await migrate(db, { migrationsDir: migrations, log: say });
    say(`${r.applied.length} migration(s) applied`);
  } catch (e) {
    say("schema public is now EMPTY and the migrations failed: fix the cause and run pnpm db:migrate:remote --apply");
    throw e;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runRemoteCommand("db:reset:remote", { flags: ["destroy-votes"] }, async ({ opts, env, rehearse, target, say }) => {
    const db = await openRemote(resolveRemoteDatabase({ rehearse, env }).session);
    try {
      await resetRemote(db, { destroyVotes: opts["destroy-votes"] === true, ask: (p) => askPhrase(p, rehearse, target), say });
    } finally {
      await db.close();
    }
    return 0;
  });
}
