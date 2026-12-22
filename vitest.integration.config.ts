import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (p: string) => fileURLToPath(new URL(p, import.meta.url));

/**
 * Integration tests of server modules and database tooling (plan step 11).
 *   pnpm test:integration          in-memory PGlite per test file (no Docker needed)
 *   pnpm test:integration:docker   a disposable postgres:17 container, a scratch database per test file
 *   PEMIRA_TEST_DB=docker PEMIRA_TEST_DATABASE_URL=postgres://...@127.0.0.1:.../db pnpm test:integration
 * See tests/integration/setup/db.ts and README.md ("Test suites").
 */
export default defineConfig({
  resolve: {
    alias: {
      "@": src("./src"),
      "server-only": src("./vitest.server-only-stub.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["tests/integration/**/*.test.ts", "tests/secrecy/**/*.test.ts"],
    globalSetup: ["./tests/integration/setup/global.ts"],
    setupFiles: ["./tests/integration/setup/db.ts"],
    pool: "forks",
    // Each file holds its own PGlite (about 100 MB); keep the number of parallel files modest.
    maxWorkers: 4,
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
