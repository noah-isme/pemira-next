import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (p: string) => fileURLToPath(new URL(p, import.meta.url));

/** Schema tests (plan step 10). Docker half runs with PEMIRA_TEST_DOCKER=1 (own disposable postgres:17). */
export default defineConfig({
  resolve: { alias: { "@": src("./src") } },
  test: {
    environment: "node",
    include: ["tests/schema/**/*.test.ts"],
    pool: "forks",
    testTimeout: 120_000,
    hookTimeout: 180_000,
  },
});
