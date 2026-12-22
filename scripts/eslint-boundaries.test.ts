// @vitest-environment node
/**
 * The ESLint rules of plan step 13 (eslint.config.mjs) fire where they should: client code importing a server
 * module, a second pool query inside withTx, and use of the pool outside src/server/db.ts.
 */
import path from "node:path";
import { ESLint } from "eslint";
import { describe, expect, test, vi } from "vitest";

// The first lintText loads the whole Next/TypeScript ESLint config (several seconds under a parallel run).
vi.setConfig({ testTimeout: 60_000 });

const root = path.resolve(__dirname, "..");
const eslint = new ESLint({ cwd: root });
const lint = async (file: string, code: string) => {
  const [r] = await eslint.lintText(code, { filePath: path.join(root, file) });
  return r.messages.filter((m) => m.severity === 2).map((m) => m.ruleId);
};

describe("client code may not import server modules", () => {
  for (const spec of ["@/server/db", "@/server/http", "../server/storage", "../../server/auth/password", "@/env/server", "../env/server"]) {
    test(`a view importing ${spec} is an error`, async () => {
      expect(await lint("src/views/Probe.tsx", `import x from "${spec}";\nexport const y = x;\n`)).toContain("no-restricted-imports");
    });
  }
  test("server modules, route handlers and client-safe modules are fine", async () => {
    expect(await lint("src/server/probe.ts", `import { query } from "./db";\nexport const y = query;\n`)).toEqual([]);
    expect(await lint("src/app/api/v1/probe/route.ts", `import { ok, route } from "@/server/http";\nexport const GET = route(() => ok(1));\n`)).toEqual([]);
    expect(await lint("src/views/Probe.tsx", `import { apiFetch } from "../utils/apiClient";\nimport "server-only-not";\nexport const y = apiFetch;\n`)).not.toContain("no-restricted-imports");
  });
});

describe("withTx: no second pool query inside the callback", () => {
  test("query(), a nested withTx, acquire() and pool.query inside withTx are errors", async () => {
    const code = `import { query, withTx, acquire } from "./db";
declare const pool: { query(s: string): Promise<unknown> };
export async function f() {
  await withTx(async (tx) => {
    await tx.query("SELECT 1");
    await query("SELECT 2");
    await withTx(async () => 1);
    await acquire();
    await pool.query("SELECT 3");
  });
}
`;
    const errors = await lint("src/server/probe.ts", code);
    expect(errors.filter((e) => e === "no-restricted-syntax")).toHaveLength(4);
  });
  test("tx.query inside, and query() outside a transaction, are fine; getPool() is reserved to db.ts", async () => {
    expect(await lint("src/server/probe.ts", `import { query, withTx } from "./db";\nexport async function f() {\n  await query("SELECT 1");\n  return withTx((tx) => tx.query("SELECT 2"));\n}\n`)).toEqual([]);
    expect(await lint("src/server/probe.ts", `import { getPool } from "./db";\nexport const p = getPool();\n`)).toContain("no-restricted-syntax");
  });
});
