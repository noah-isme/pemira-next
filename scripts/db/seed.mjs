#!/usr/bin/env node
// pnpm db:seed [--pglite <dir> | --url <url>]
//
// Loads the TARGET seed (plan step 13) into a LOCAL database that already has the schema (pnpm db:reset or
// pnpm db:migrate first). The seed module is tests/contract/seed/target.ts and must export
//     buildTargetSeedSql(now: Date): string | Promise<string>
// returning plain SQL (no psql meta-commands, no transaction control); it runs in one transaction.
// If the module is missing this command says so and exits 2.
// Any host that is not on the local allowlist is refused (URL, PGHOST or host= parameter).
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, projectRoot } from "./lib/db.mjs";
import { assertPlainSql, bookkeepingExists } from "./lib/migrate.mjs";
import { installServerOnlyStub } from "./lib/server-only-hook.mjs";
import { describeTarget, guardLocal, openTarget, resolveTarget } from "./lib/target.mjs";

export const TARGET_SEED_MODULE = path.join(projectRoot, "tests/contract/seed/target.ts");

export class SeedMissingError extends Error {
  constructor() {
    super(`the target seed ${path.relative(projectRoot, TARGET_SEED_MODULE)} does not exist yet (plan step 13)`);
    this.name = "SeedMissingError";
  }
}

/** @param {{ exec: (sql: string) => Promise<void>, query: Function }} db @param {(m: string) => void} say */
export async function runSeed(db, say, modulePath = TARGET_SEED_MODULE) {
  if (!fs.existsSync(modulePath)) throw new SeedMissingError();
  if (!(await bookkeepingExists(db))) throw new Error("the database has no schema yet; run pnpm db:reset (or pnpm db:migrate) first");
  // The seed hashes with src/server/auth/password.ts, which imports "server-only": resolve it to its empty build.
  installServerOnlyStub();
  const { tsImport } = await import("tsx/esm/api");
  const mod = await tsImport(pathToFileURL(modulePath).href, import.meta.url);
  const build = mod.buildTargetSeedSql ?? mod.default?.buildTargetSeedSql;
  if (typeof build !== "function") throw new Error(`${modulePath} must export buildTargetSeedSql(now: Date)`);
  const sql = await build(new Date());
  assertPlainSql(path.basename(modulePath), sql);
  await db.exec("BEGIN");
  try {
    await db.exec(sql);
    await db.exec("COMMIT");
  } catch (e) {
    await db.exec("ROLLBACK").catch(() => {});
    throw e;
  }
  say(`target seed loaded (${sql.length} bytes of SQL)`);
}

/** @param {Record<string, string | boolean>} opts @param {Record<string, string | undefined>} [env] */
export async function seed(opts, env = process.env) {
  const target = resolveTarget(opts, env);
  guardLocal(target, "seed this database", env);
  if (!fs.existsSync(TARGET_SEED_MODULE)) throw new SeedMissingError();
  const db = await openTarget(target, "db:seed");
  try {
    await runSeed(db, (m) => console.log(`[db:seed] ${describeTarget(target)}: ${m}`));
  } finally {
    await db.close();
  }
}

if (process.argv[1]?.endsWith("seed.mjs")) {
  try {
    await seed(parseArgs(process.argv.slice(2)).opts);
  } catch (e) {
    console.error(`[db:seed] ${e instanceof Error ? e.message : String(e)}`);
    process.exit(e instanceof SeedMissingError ? 2 : 1);
  }
}
