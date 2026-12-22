/**
 * src/server/db.ts: one pool per process, also when the module is evaluated again (what `next dev` hot reload
 * does), and the pool works against the suite's engine.
 */
import { expect, test, vi } from "vitest";
import { testDb } from "../support/db";

test("re-evaluating the module (hot reload) reuses the one pool", async () => {
  const first = await import("@/server/db");
  const pool = first.getPool();
  vi.resetModules();
  const second = await import("@/server/db");
  expect(second).not.toBe(first); // really a fresh module instance
  expect(second.getPool()).toBe(pool);
  expect(second.poolsCreated()).toBe(1);
});

test("the pool queries the test database and survives a dropped idle connection", async () => {
  const { getPool } = await import("@/server/db");
  const r = await getPool().query("SELECT current_setting('server_version_num')::int AS v");
  expect(r.rows[0].v).toBe(testDb().versionNum);
  // Kill the idle client's backend (Docker) / connection (PGlite); the pool must not crash the process.
  const client = await getPool().connect();
  client.release(new Error("drop it")); // destroys the client, like a dropped connection
  expect((await getPool().query("SELECT 1 AS one")).rows[0].one).toBe(1);
});
