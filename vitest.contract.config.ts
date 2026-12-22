import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

// Contract/integration tests (need Postgres; see .github/workflows/ci.yml). Added in later steps.
export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      "server-only": fileURLToPath(new URL("./vitest.server-only-stub.ts", import.meta.url)),
    },
  },
  test: { environment: "node", include: ["tests/contract/**/*.test.ts"] },
});
