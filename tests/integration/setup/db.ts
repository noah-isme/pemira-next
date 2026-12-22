/**
 * Per-test-file database for the integration suite (vitest setupFiles: runs before each test file).
 *
 * - PEMIRA_TEST_DB=pglite (default): a fresh in-memory PGlite with the role bootstrap and every migration,
 *   served by pglite-socket on an ephemeral 127.0.0.1 port, so server modules use their real `pg` code path.
 * - PEMIRA_TEST_DB=docker: a fresh scratch database on PEMIRA_TEST_DATABASE_URL (local hosts only), migrated
 *   the same way, dropped after the file.
 * The URL is exported as DATABASE_URL before the test file is imported, so `src/server/db.ts` picks it up.
 * A database whose host is not on the local allowlist is refused before anything connects.
 */
import { afterAll } from "vitest";
import { migrationsDir, openPg, pgliteAdapter, rolesFile, serverVersionNum } from "../../../scripts/db/lib/db.mjs";
import { migrate } from "../../../scripts/db/lib/migrate.mjs";
import { createScratchDatabase } from "../../../scripts/db/lib/scratch-db.mjs";
import { resolveTestDatabase } from "../../../scripts/db/lib/test-db.mjs";
import type { TestDbInfo } from "../support/db";

const choice = resolveTestDatabase(process.env);
let info: TestDbInfo;
let teardown: () => Promise<void>;

if (choice.engine === "pglite") {
  const { PGlite } = await import("@electric-sql/pglite");
  const { PGLiteSocketServer } = await import("@electric-sql/pglite-socket");
  const db = await PGlite.create();
  await migrate(pgliteAdapter(db, false), { migrationsDir, rolesFile, applyLocalRoles: true });
  const server = new PGLiteSocketServer({ db, port: 0, host: "127.0.0.1", maxConnections: 32 });
  await server.start();
  const port = Number(server.getServerConn().split(":").pop());
  info = { engine: "pglite", url: `postgres://postgres:postgres@127.0.0.1:${port}/postgres?sslmode=disable`, versionNum: 0 };
  teardown = async () => {
    await server.stop();
    await db.close();
  };
} else {
  const scratch = await createScratchDatabase(choice.serverUrl, "pemira_it");
  const c = await openPg(scratch.url);
  try {
    await migrate(c, { migrationsDir, rolesFile, applyLocalRoles: true });
  } finally {
    await c.close();
  }
  info = { engine: "docker", url: scratch.url, versionNum: 0 };
  teardown = scratch.drop;
}

{
  const c = await openPg(info.url);
  info.versionNum = await serverVersionNum(c);
  await c.close();
}

// Local fixtures for the server env schema (src/env/schema.ts); nothing here reaches a real service.
process.env.DATABASE_URL = info.url;
process.env.DB_POOL_MAX ??= "3";
process.env.JWT_SECRET ??= "integration-test-only-jwt-secret-0000000000";
process.env.ACCOUNT_CODE_PEPPER ??= "integration-test-only-account-code-pepper-00";
// `http://localhost` is the base URL of the in-process dispatcher (tests/integration/support/dispatch.ts).
process.env.APP_ORIGINS ??= "http://127.0.0.1:3000,http://localhost";
process.env.SUPABASE_URL ??= "http://127.0.0.1:9";
process.env.SUPABASE_SECRET_KEY ??= "integration-test-only";
process.env.SUPABASE_MEDIA_BUCKET ??= "pemira-media";
process.env.SUPABASE_BRANDING_BUCKET ??= "pemira-branding";
process.env.SUPABASE_SIGNATURE_BUCKET ??= "pemira-signatures";
process.env.SUPABASE_IMPORT_BUCKET ??= "pemira-imports";
(globalThis as { __pemiraTestDb?: TestDbInfo }).__pemiraTestDb = info;

afterAll(async () => {
  const pool = (globalThis as Record<symbol, { end(): Promise<void> } | undefined>)[Symbol.for("pemira.db.pool")];
  if (pool) {
    await pool.end();
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("pemira.db.pool")];
  }
  await teardown();
});
