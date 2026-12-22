#!/usr/bin/env node
// pnpm db:drift:remote [--bootstrap-only] [--docker-url <url>] [--rehearse-local]        read-only on the remote
//
// Compares schema public of the Supabase project with a catalog built from db/migrations on a disposable Docker
// Postgres of the same major version: the summary of lib/catalog.mjs, privileges and default privileges included.
// The remote side is read in one READ ONLY transaction.
//   --bootstrap-only   before the first migration: compares the untouched project with db/local/roles.sql alone,
//                      to show how the project's real starting grants differ from the local bootstrap.
//   --docker-url       use this running local Postgres (a scratch database is created and dropped) instead of
//                      starting a container.
// Reported apart, without failing: default privileges of supabase_admin, and of no other role.
// They apply only to objects that role creates, postgres cannot change them, and an object in public owned by
// it would show up as an owner or privilege difference.
// Exit 0: no difference. 1: differences (listed). 2: error. 3: refused.
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { startDockerPostgres } from "./docker-pg.mjs";
import { compareDatabases } from "./lib/catalog.mjs";
import { migrationsDir, openPg, rolesFile, serverVersionNum } from "./lib/db.mjs";
import { bookkeepingExists, migrate } from "./lib/migrate.mjs";
import { openRemote, readOnly, RefusedError, runRemoteCommand } from "./lib/remote-cli.mjs";
import { resolveRemoteDatabase } from "./lib/remote-env.mjs";
import { withScratchDatabase } from "./lib/scratch-db.mjs";

/** @typedef {ReturnType<typeof import("./lib/catalog.mjs").diffSummaries>} Diffs */

const major = (/** @type {number} */ v) => Math.floor(v / 10000);
const isPlatformDefault = (/** @type {Diffs[number]} */ d) => d.section === "defaultPrivileges" && d.key.startsWith("supabase_admin in ") && d.b === undefined;

/**
 * @param {import("./lib/db.mjs").Adapter} remote
 * @param {{ dockerUrl?: string, bootstrapOnly?: boolean, migrations?: string, say?: (m: string) => void }} [o]
 * @returns {Promise<{ diffs: Diffs, platform: Diffs, versions: { a: string, b: string } }>} a: remote, b: Docker
 */
export async function driftRemote(remote, { dockerUrl, bootstrapOnly = false, migrations = migrationsDir, say = () => {} } = {}) {
  const want = major(await serverVersionNum(remote));
  if (bootstrapOnly && (await bookkeepingExists(remote))) throw new RefusedError("--bootstrap-only is for a project that has no migration applied yet");
  const container = dockerUrl ? null : await startDockerPostgres({ image: `postgres:${want}`, log: say });
  const onSignal = () => {
    container?.stop();
    process.exit(130);
  };
  for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, onSignal);
  try {
    return await withScratchDatabase(container?.url ?? /** @type {string} */ (dockerUrl), "pemira_drift_remote", async (url) => {
      const local = await openPg(url);
      try {
        const have = major(await serverVersionNum(local));
        if (have !== want) throw new RefusedError(`the project runs PostgreSQL ${want} and the comparison database ${have}; compare the same major version`);
        if (bootstrapOnly) await local.exec(fs.readFileSync(rolesFile, "utf8"));
        else await migrate(local, { migrationsDir: migrations, rolesFile, applyLocalRoles: true });
        const { diffs, versions } = await readOnly(remote, async () => {
          // Definition text depends on the search path: give the remote the Docker default for this transaction.
          await remote.exec(`SET LOCAL search_path = "$user", public`);
          return compareDatabases(remote, local, { publicOnly: true });
        });
        return { diffs: diffs.filter((d) => !isPlatformDefault(d)), platform: diffs.filter(isPlatformDefault), versions };
      } finally {
        await local.close();
      }
    });
  } finally {
    for (const sig of ["SIGINT", "SIGTERM"]) process.off(sig, onSignal);
    container?.stop();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runRemoteCommand("db:drift:remote", { flags: ["bootstrap-only"], values: ["docker-url"] }, async ({ opts, env, rehearse, say }) => {
    const db = await openRemote(resolveRemoteDatabase({ rehearse, env }).session);
    try {
      const { diffs, platform, versions } = await driftRemote(db, {
        bootstrapOnly: opts["bootstrap-only"] === true,
        dockerUrl: typeof opts["docker-url"] === "string" ? opts["docker-url"] : undefined,
        say,
      });
      say(`remote: ${versions.a}`);
      say(`Docker: ${versions.b}`);
      for (const d of platform) say(`platform default privileges (not a difference): ${d.key}: ${d.a}`);
      for (const d of diffs) say(`${d.section} ${d.key}\n    remote: ${d.a ?? "(absent)"}\n    Docker: ${d.b ?? "(absent)"}`);
      say(diffs.length === 0 ? "no difference within public" : `${diffs.length} difference(s)`);
      return diffs.length === 0 ? 0 : 1;
    } finally {
      await db.close();
    }
  });
}
