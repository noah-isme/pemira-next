// @vitest-environment node
// Fabricated source files only.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";
import { afterAll, describe, expect, test } from "vitest";
import { projectRoot } from "./db/lib/db.mjs";
import { resolveRemoteDatabase } from "./db/lib/remote-env.mjs";

const REF = "abcdefghijklmnopqrst";
const HOST = "aws-0-test-region-1.pooler.supabase.com";
const PASSWORD = "p@ss/w#rd$HOME%9'x";
const SECRETS = [PASSWORD, encodeURIComponent(PASSWORD), HOST, REF, "sb_secret_fabricated", "old-jwt-secret", "localpw"];
const SOURCE = `APP_ENV=development
DATABASE_URL=postgres://pemira:localpw@localhost:5432/pemira?sslmode=disable
# Production
# DATABASE_URL="postgres://postgres.${REF}:${PASSWORD}@${HOST}:5432/postgres?sslmode=require&pool_max_conns=5"
JWT_SECRET=old-jwt-secret
SUPABASE_URL=https://${REF}.supabase.co # the project
SUPABASE_SECRET_KEY=sb_secret_fabricated
SUPABASE_MEDIA_BUCKET=media-old
`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pemira-env-local-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

let n = 0;
function create(source: string, to = path.join(tmp, `out-${++n}`)) {
  const from = path.join(tmp, `in-${n}`);
  fs.writeFileSync(from, source);
  const r = spawnSync(process.execPath, ["scripts/create-env-local.mjs", "--from", from, "--to", to], { cwd: projectRoot, encoding: "utf8" });
  const out = r.stdout + r.stderr;
  for (const s of SECRETS) expect(out).not.toContain(s);
  return { status: r.status, out, to };
}

describe("create-env-local", () => {
  test("copies by name, finds the commented pooler line, generates the app's secrets, prints no value", () => {
    const { status, out, to } = create(SOURCE);
    expect(out).toMatch(/DATABASE_URL: copied \(line 4, commented out there; port set to 6543; password percent-encoded; parameters replaced/);
    expect(out).toMatch(/project abcd\.\.\./);
    expect(out).toMatch(/SUPABASE_PUBLISHABLE_KEY: NOT in the source/);
    expect(status).toBe(0);
    expect(fs.statSync(to).mode & 0o777).toBe(0o600);
    const env = parseEnv(fs.readFileSync(to, "utf8")) as Record<string, string>;
    expect(resolveRemoteDatabase({ rehearse: false, env }).session).toMatchObject({ password: PASSWORD, host: HOST, port: 5432 });
    expect(env.DATABASE_URL).toMatch(/:6543\/postgres\?sslmode=verify-full$/);
    expect(env.DATABASE_URL).not.toMatch(/[$'#]/);
    expect(env).toMatchObject({ SUPABASE_MEDIA_BUCKET: "media-old", SUPABASE_IMPORT_BUCKET: "pemira-imports" });
    expect(env.JWT_SECRET).toHaveLength(64);
    expect(env.JWT_SECRET).not.toBe(env.ACCOUNT_CODE_PEPPER);
    expect(env.APP_ENV).toBeUndefined();
    for (const v of [env.JWT_SECRET, env.ACCOUNT_CODE_PEPPER]) expect(out).not.toContain(v);
  });

  test("an existing file is left as it is", () => {
    const to = path.join(tmp, "existing");
    fs.writeFileSync(to, "KEEP=1\n");
    expect(create(SOURCE, to).status).toBe(2);
    expect(fs.readFileSync(to, "utf8")).toBe("KEEP=1\n");
  });

  test.each([
    ["no pooler line", SOURCE.replace(HOST, "db.example.com"), /no DATABASE_URL line/],
    ["two different pooler lines", `${SOURCE}DATABASE_URL=postgres://postgres.${REF}:localpw@${HOST}:6543/postgres\n`, /several different pooler DATABASE_URL lines \(4, 9\)/],
    ["another project's address", SOURCE.replace(`https://${REF}`, "https://zzzzzzzzzzzzzzzzzzzz"), /do not name the same project/],
    ["a public key as the secret one", SOURCE.replace("sb_secret_fabricated", "sb_publishable_x"), /not a secret/],
    ["no address", SOURCE.replace(/^SUPABASE_URL.*$/m, ""), /does not set SUPABASE_URL/],
  ])("refuses %s and creates nothing", (_what, source, message) => {
    const r = create(source);
    expect(r.status).toBe(2);
    expect(r.out).toMatch(message);
    expect(fs.existsSync(r.to)).toBe(false);
  });
});
