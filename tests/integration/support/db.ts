import pg from "pg";

export type TestDbInfo = { engine: "pglite" | "docker"; url: string; versionNum: number };

/** The database of this test file (set up by tests/integration/setup/db.ts). */
export function testDb(): TestDbInfo {
  const info = (globalThis as { __pemiraTestDb?: TestDbInfo }).__pemiraTestDb;
  if (!info) throw new Error("integration database not set up: run through vitest.integration.config.ts");
  return info;
}

/** A dedicated client on the test database; the caller ends it. */
export async function connect(): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: testDb().url });
  await c.connect();
  return c;
}

/** True when a local Docker Postgres is available to the suite (the Docker leg of the CI matrix, or test:integration:docker). */
export const dockerServerUrl = (): string | undefined => process.env.PEMIRA_TEST_DATABASE_URL || undefined;
