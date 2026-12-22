// @vitest-environment node
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { devStorage, loadKeepingShell } from "./dev-storage.mjs";

const buckets = { media: { env: "SUPABASE_MEDIA_BUCKET", default: "pemira-media" } };
const run = (shell: Record<string, string>, names: string[]) => devStorage({ shell, configured: (n) => names.includes(n), buckets, port: 1, key: "k" });

test("pnpm dev uses the stand-in even when .env.local names a project, bucket names included", () => {
  const r = run({}, ["SUPABASE_URL", "SUPABASE_SECRET_KEY", "SUPABASE_MEDIA_BUCKET"]);
  expect(r).toMatchObject({ standIn: true, overrides: { SUPABASE_URL: "http://127.0.0.1:1", SUPABASE_SECRET_KEY: "k", SUPABASE_MEDIA_BUCKET: "pemira-media" } });
  expect(r.notice).toMatch(/ignored/);
  expect(run({}, []).notice).toBeNull();
});
test("only the explicit opt-in uses the configured storage, and says so", () => {
  expect(run({ PEMIRA_DEV_REMOTE_STORAGE: "1" }, ["SUPABASE_URL", "SUPABASE_SECRET_KEY"])).toMatchObject({ standIn: false, overrides: {}, notice: expect.stringMatching(/WARNING/) });
  expect(run({ PEMIRA_DEV_REMOTE_STORAGE: "1" }, []).standIn).toBe(true);
  expect(run({ PEMIRA_DEV_REMOTE_STORAGE: "yes" }, ["SUPABASE_URL", "SUPABASE_SECRET_KEY"]).standIn).toBe(true);
});
test("the opt-in in an env file does not count: only the shell's own environment does", () => {
  const { loadEnvConfig } = createRequire(createRequire(import.meta.url).resolve("next/package.json"))("@next/env");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pemira-dev-env-"));
  const before = { ...process.env };
  try {
    delete process.env.PEMIRA_DEV_REMOTE_STORAGE;
    fs.writeFileSync(path.join(dir, ".env"), "PEMIRA_DEV_REMOTE_STORAGE=1\n");
    const { shell, loaded } = loadKeepingShell(() => loadEnvConfig(dir, true, { info: () => {}, error: () => {} }, true) as { combinedEnv: Record<string, string> });
    expect(loaded.combinedEnv.PEMIRA_DEV_REMOTE_STORAGE).toBe("1");
    expect(process.env.PEMIRA_DEV_REMOTE_STORAGE).toBe("1");
    expect(devStorage({ shell, configured: () => true, buckets, port: 1, key: "k" }).standIn).toBe(true);
  } finally {
    process.env = before;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
