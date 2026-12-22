import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": src("./src"),
      // `server-only` throws outside the react-server condition; stub it for unit tests.
      "server-only": src("./vitest.server-only-stub.ts"),
    },
  },
  test: {
    environment: "jsdom",
    // Tests that render long tables take 2-3 s alone and passed the default 5 s when other suites ran beside them.
    testTimeout: 20_000,
    setupFiles: ["./vitest.setup.ts"],
    include: ["src/**/*.test.{ts,tsx}", "scripts/**/*.test.ts"],
    exclude: ["tests/contract/**", "node_modules/**"],
  },
});
