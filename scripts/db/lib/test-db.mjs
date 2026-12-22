// Which database the integration suite runs on (vitest.integration.config.ts, tests/integration/setup/db.ts).
//   PEMIRA_TEST_DB=pglite (default)  an in-memory PGlite per test file, served on an ephemeral 127.0.0.1 port
//   PEMIRA_TEST_DB=docker            a scratch database per test file on PEMIRA_TEST_DATABASE_URL (a local
//                                    Docker Postgres; `pnpm test:integration:docker` starts a disposable one)
// The Docker URL must pass the local-host guard (URL host, host= parameter, PGHOST); so must PGHOST in any mode.
import { assertLocalDatabase } from "./local-hosts.mjs";

/** @typedef {{ engine: "pglite" } | { engine: "docker", serverUrl: string }} TestDatabase */

/** @param {Record<string, string | undefined>} env @returns {TestDatabase} */
export function resolveTestDatabase(env = process.env) {
  const engine = (env.PEMIRA_TEST_DB ?? "pglite").toLowerCase();
  if (engine === "pglite") {
    assertLocalDatabase({ url: null, env, purpose: "run the integration tests" });
    return { engine: "pglite" };
  }
  if (engine === "docker") {
    const url = env.PEMIRA_TEST_DATABASE_URL;
    if (!url) throw new Error("PEMIRA_TEST_DB=docker needs PEMIRA_TEST_DATABASE_URL (or run pnpm test:integration:docker)");
    assertLocalDatabase({ url, env, purpose: "run the integration tests" });
    return { engine: "docker", serverUrl: url };
  }
  throw new Error(`PEMIRA_TEST_DB must be "pglite" or "docker", not "${engine}"`);
}
