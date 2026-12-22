import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end suite (plan step 11): Docker Postgres with the target schema (postgres:17), the storage stand-in
 * with the real bucket limits, and a production Next.js build. `pnpm test:e2e:next` brings the stack up and down
 * (tests/e2e/support/stack-next.ts).
 *
 * Specs: tests/e2e/next/**; the table in tests/e2e/README.md names the step in which each one joined.
 */
const external = process.env.E2E_BASE_URL;
const port = Number(process.env.E2E_NEXTMODE_NEXT_PORT ?? 3107);

export default defineConfig({
  testDir: "./tests/e2e/next",
  testMatch: "**/*.spec.ts",
  // Specs import the target seed, which imports server modules: `server-only` is stubbed there, as in vitest.config.ts.
  tsconfig: "./tests/e2e/tsconfig.json",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: !!process.env.CI,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report-next" }]],
  outputDir: "test-results-next",
  globalSetup: external ? undefined : "./tests/e2e/support/global-setup-next.ts",
  use: {
    baseURL: external ?? `http://127.0.0.1:${port}`,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    locale: "id-ID",
    timezoneId: "Asia/Jakarta",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
