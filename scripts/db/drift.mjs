#!/usr/bin/env node
// pnpm db:drift [--docker-url <url>] [--migrations <dir>] [--json]
//
// Applies the migrations (after the local role bootstrap) from empty to
//   A: an in-memory PGlite, and
//   B: a scratch database created on the Docker Postgres at --docker-url / PEMIRA_DRIFT_DATABASE_URL /
//      PEMIRA_TEST_DATABASE_URL (local hosts only; dropped afterwards),
// then compares the normalised catalog summaries (scripts/db/lib/catalog.mjs).
// Exit 0: identical. Exit 1: differences (listed). Exit 2: a side failed to migrate or another error.
// `pnpm db:drift:docker` runs it against a disposable postgres container (scripts/db/docker-pg.mjs).
import { pathToFileURL } from "node:url";
import { migrationsDir as defaultMigrations, openPg, openPglite, parseArgs, rolesFile } from "./lib/db.mjs";
import { compareDatabases } from "./lib/catalog.mjs";
import { migrate } from "./lib/migrate.mjs";
import { withScratchDatabase } from "./lib/scratch-db.mjs";

const { opts } = parseArgs(process.argv.slice(2));
const dir = typeof opts.migrations === "string" ? opts.migrations : defaultMigrations;
const dockerUrl = typeof opts["docker-url"] === "string" ? opts["docker-url"] : (process.env.PEMIRA_DRIFT_DATABASE_URL ?? process.env.PEMIRA_TEST_DATABASE_URL);

/**
 * @param {string} migrations
 * @param {string} serverUrl
 * @returns {Promise<{ diffs: ReturnType<typeof import("./lib/catalog.mjs").diffSummaries>, versions: any }>}
 */
export async function driftCheck(migrations, serverUrl) {
  const a = await openPglite(undefined);
  try {
    try {
      await migrate(a, { migrationsDir: migrations, rolesFile, applyLocalRoles: true });
    } catch (e) {
      throw new Error(`PGlite half: ${e instanceof Error ? e.message : String(e)}`);
    }
    return await withScratchDatabase(serverUrl, "pemira_drift", async (url) => {
      const b = await openPg(url);
      try {
        try {
          await migrate(b, { migrationsDir: migrations, rolesFile, applyLocalRoles: true });
        } catch (e) {
          throw new Error(`Docker half: ${e instanceof Error ? e.message : String(e)}`);
        }
        return await compareDatabases(a, b);
      } finally {
        await b.close();
      }
    });
  } finally {
    await a.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!dockerUrl) {
    console.error("[drift] needs a local Docker Postgres: set PEMIRA_DRIFT_DATABASE_URL or pass --docker-url, or run `pnpm db:drift:docker`");
    process.exit(2);
  }
  try {
    const { diffs, versions } = await driftCheck(dir, dockerUrl);
    console.log(`[drift] A: ${versions.a}`);
    console.log(`[drift] B: ${versions.b}`);
    if (opts.json) console.log(JSON.stringify(diffs, null, 2));
    if (diffs.length === 0) {
      console.log("[drift] no differences: the catalogs are identical after normalisation");
      process.exit(0);
    }
    for (const d of diffs) console.log(`[drift] ${d.section} ${d.key}\n    A (PGlite): ${d.a ?? "(absent)"}\n    B (Docker): ${d.b ?? "(absent)"}`);
    console.log(`[drift] ${diffs.length} difference(s)`);
    process.exit(1);
  } catch (e) {
    console.error(`[drift] ${e instanceof Error ? e.message : String(e)}`);
    process.exit(2);
  }
}
