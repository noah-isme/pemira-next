// @vitest-environment node
// Nothing here connects: host policy, redaction and option handling of the *:remote commands (plan step 12).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import { fingerprint, reportClientScan, scanClientFiles, scanForSecrets, secretsOf } from "../../check-secrets.mjs";
import { execFileSync } from "node:child_process";
import { askPhrase } from "./remote-cli.mjs";
import { createRedactor, describeError } from "./redact.mjs";
import { describeSources, loadRemoteEnv, projectIdentity, resolveKey, resolveRemoteApi, resolveRemoteDatabase } from "./remote-env.mjs";

const REF = "abcdefghijklmnopqrst";
const PASSWORD = "p@ss/w0rd-long";
const HOST = "aws-0-test-region-1.pooler.supabase.com";
const url = (over: { host?: string; port?: number; user?: string; query?: string } = {}) =>
  `postgres://${over.user ?? `postgres.${REF}`}:${encodeURIComponent(PASSWORD)}@${over.host ?? HOST}:${over.port ?? 6543}/postgres${over.query ?? "?sslmode=verify-full"}`;
const API = `https://${REF}.supabase.co`;
const LOCAL = "postgres://postgres:localdev@127.0.0.1:5999/x?sslmode=disable";
const remote = (env: Record<string, string>) => () => resolveRemoteDatabase({ rehearse: false, env: { SUPABASE_URL: API, ...env } });
const rehearsal = (env: Record<string, string>) => () => resolveRemoteDatabase({ rehearse: true, env });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pemira-remote-env-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("host policy", () => {
  test("the project's transaction pooler is accepted; administration uses the same host in session mode over verified TLS", () => {
    const r = remote({ DATABASE_URL: url(), SUPABASE_URL: API })();
    expect(r.session).toMatchObject({ host: HOST, port: 5432, user: `postgres.${REF}`, password: PASSWORD, database: "postgres", ssl: { rejectUnauthorized: true } });
    // The app connects with the URL as it is set in Vercel and brings its own CA.
    expect(remote({ DATABASE_URL: url(), SUPABASE_DB_CA_FILE: "db/certs/supabase-prod-ca-2021.crt" })().appUrl).toBe(url());
  });

  test.each([
    ["a local host", { DATABASE_URL: LOCAL }],
    ["another remote host", { DATABASE_URL: url({ host: "db.example.com" }) }],
    ["a look-alike host", { DATABASE_URL: url({ host: `${HOST}.example.com` }) }],
    ["the session port", { DATABASE_URL: url({ port: 5432 }) }],
    ["a user without a project ref", { DATABASE_URL: url({ user: "postgres" }) }],
    ["no TLS", { DATABASE_URL: url({ query: "" }) }],
    ["unverified TLS", { DATABASE_URL: url({ query: "?sslmode=no-verify" }) }],
    ["a host= parameter", { DATABASE_URL: url({ query: "?sslmode=verify-full&host=evil.example.com" }) }],
    ["a libpq compatibility parameter", { DATABASE_URL: url({ query: "?sslmode=verify-full&uselibpqcompat=true" }) }],
    ["a repeated parameter", { DATABASE_URL: url({ query: "?sslmode=verify-full&sslmode=no-verify" }) }],
    ["no SUPABASE_URL", { DATABASE_URL: url(), SUPABASE_URL: "" }],
    ["another project in SUPABASE_URL", { DATABASE_URL: url(), SUPABASE_URL: "https://zzzzzzzzzzzzzzzzzzzz.supabase.co" }],
    ["PGHOST in the environment", { DATABASE_URL: url(), PGHOST: "db.example.com" }],
    ["PGOPTIONS in the environment", { DATABASE_URL: url(), PGOPTIONS: "-c x=y" }],
    ["nothing", {}],
  ])("remote mode refuses %s, naming no value", (_what, env) => {
    let message = "";
    try {
      remote(env as Record<string, string>)();
    } catch (e) {
      message = String(e);
    }
    expect(message).toMatch(/^RemoteConfigError/);
    for (const v of [REF, PASSWORD, encodeURIComponent(PASSWORD), HOST, "example.com", "127.0.0.1"]) expect(message).not.toContain(v);
  });

  test("a rehearsal accepts local hosts only", () => {
    expect(rehearsal({ DATABASE_URL: LOCAL })().session).toMatchObject({ host: "127.0.0.1", port: 5999, ssl: false });
    expect(rehearsal({ DATABASE_URL: url() })).toThrow(/needs DATABASE_URL to name a local host/);
    expect(rehearsal({ DATABASE_URL: `${LOCAL}&host=${HOST}` })).toThrow(/not allowed here/);
    expect(rehearsal({ DATABASE_URL: LOCAL, PGHOST: HOST })).toThrow(/unset PGHOST/);
    expect(() => resolveRemoteApi({ rehearse: true, env: { SUPABASE_URL: API } })).toThrow(/local host/);
    expect(() => resolveRemoteApi({ rehearse: false, env: { SUPABASE_URL: "http://127.0.0.1:1" } })).toThrow(/rehearse-local/);
    expect(resolveRemoteApi({ rehearse: false, env: { SUPABASE_URL: API } }).url).toBe(API);
  });

  test("a rehearsal never reads .env.local; remote mode lets the shell win over it", () => {
    const file = path.join(tmp, "env");
    fs.writeFileSync(file, `DATABASE_URL="from-file"\nSUPABASE_URL=from-file\n`);
    expect(loadRemoteEnv({ rehearse: true, env: { A: "1" }, file })).toEqual({ A: "1" });
    expect(loadRemoteEnv({ rehearse: false, env: { DATABASE_URL: "from-shell", SUPABASE_URL: "" }, file })).toMatchObject({ DATABASE_URL: "from-shell", SUPABASE_URL: "from-file" });
    expect(describeSources({ rehearse: false, env: { DATABASE_URL: "from-shell", SUPABASE_URL: "" }, file })).toBe("shell: DATABASE_URL; .env.local: SUPABASE_URL");
  });

  test("the project is identified by four characters of its ref, never the ref", () => {
    expect(projectIdentity({ rehearse: false, env: { DATABASE_URL: url(), SUPABASE_URL: API } })).toBe("project abcd...");
    expect(() => projectIdentity({ rehearse: false, env: { DATABASE_URL: url() } })).toThrow(/SUPABASE_URL is not set/);
    expect(projectIdentity({ rehearse: true, env: {} })).toBe("local rehearsal");
  });

  test("on the real project the confirmation phrase is accepted from a terminal only", async () => {
    const was = process.stdin.isTTY;
    process.stdin.isTTY = false;
    try {
      await expect(askPhrase("phrase", false, "project abcd...")).rejects.toThrow(/typed in a terminal/);
    } finally {
      process.stdin.isTTY = was;
    }
  });

  test("a swapped key is refused", () => {
    const jwt = (role: string) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ role })).toString("base64url")}.sig`;
    expect(() => resolveKey({ SUPABASE_PUBLISHABLE_KEY: "sb_secret_aaaa" }, "SUPABASE_PUBLISHABLE_KEY", false)).toThrow(/not a publishable/);
    expect(() => resolveKey({ SUPABASE_SECRET_KEY: jwt("anon") }, "SUPABASE_SECRET_KEY", false)).toThrow(/not a secret/);
    expect(resolveKey({ SUPABASE_SECRET_KEY: jwt("service_role") }, "SUPABASE_SECRET_KEY", false)).toBeTruthy();
  });
});

describe("redaction", () => {
  const redact = createRedactor(resolveRemoteDatabase({ rehearse: false, env: { DATABASE_URL: url(), SUPABASE_URL: API } }).secrets);
  test.each([
    `connect to ${url()} failed`,
    `getaddrinfo ENOTFOUND ${HOST}`,
    "connect ECONNREFUSED 203.0.113.7:5432",
    "connect EHOSTUNREACH 2406:da18:243:7400:1:2:3:4:5432",
    `password authentication failed for user "postgres"`,
    `Tenant or user postgres.${REF} not found`,
    `request to https://${REF}.supabase.co/storage/v1 failed with sb_secret_abc-DEF_123`,
    `password was ${PASSWORD} or ${encodeURIComponent(PASSWORD)}`,
  ])("%#: nothing identifying survives", (line) => {
    const out = redact(line);
    for (const v of [REF, PASSWORD, encodeURIComponent(PASSWORD), HOST, "203.0.113.7", "2406:da18", `"postgres"`, "sb_secret_abc"]) expect(out).not.toContain(v);
    expect(out).toContain("[redacted]");
  });
  test("an error is its code and message, never its detail", () => {
    const e = Object.assign(new Error("duplicate key"), { code: "23505", detail: "Key (nim)=(123) already exists.", hostname: HOST });
    expect(describeError(e, redact)).toBe("23505: duplicate key");
    expect(describeError(new AggregateError([Object.assign(new Error("connect ECONNREFUSED ::1:5432"), { code: "ECONNREFUSED" })]), redact)).toMatch(/^ECONNREFUSED/);
  });
});

describe("check:secrets", () => {
  const env = { DATABASE_URL: url(), JWT_SECRET: "jwt-secret-value-0123456789-abcdef" };
  test("finds a secret in the work tree, in an unreferenced git object and in given files, and reports no value", () => {
    const root = path.join(tmp, "repo");
    fs.mkdirSync(root);
    const git = (...a: string[]) => execFileSync("git", ["-C", root, ...a], { stdio: "pipe" });
    git("init", "-q");
    fs.writeFileSync(path.join(root, ".gitignore"), ".env*\n");
    fs.writeFileSync(path.join(root, ".env.local"), `JWT_SECRET=${env.JWT_SECRET}\n`);
    const scan = (extra: string[] = []) => scanForSecrets({ env, root, extra });
    const clean = scan();
    expect(clean.secrets.map((s) => [s.name, s.places])).toEqual([["DATABASE_URL", []], ["JWT_SECRET", []], ["DATABASE_URL password", []]]);

    fs.writeFileSync(path.join(root, "notes.md"), `token ${env.JWT_SECRET}\n`);
    git("add", "notes.md");
    fs.writeFileSync(path.join(root, "notes.md"), "removed\n");
    const log = path.join(tmp, "saved.log");
    fs.writeFileSync(log, `password ${encodeURIComponent(PASSWORD)}\n`);
    const found = scan([log]);
    expect(found.secrets.find((s) => s.name === "JWT_SECRET")?.places).toEqual(["git objects"]);
    expect(found.secrets.find((s) => s.name === "DATABASE_URL password")?.places).toHaveLength(1);
    expect(JSON.stringify(found)).not.toContain(env.JWT_SECRET);
  });
  test("a symlinked argument is followed, symlinks inside are counted as skipped, a vanished file is counted and not fatal", () => {
    const root = fs.mkdtempSync(path.join(tmp, "repo-links-"));
    execFileSync("git", ["-C", root, "init", "-q"]);
    const env = { JWT_SECRET: "fixture-jwt-secret-0000000000000000" };
    const outside = fs.mkdtempSync(path.join(tmp, "outside-"));
    fs.writeFileSync(path.join(outside, "kept.log"), env.JWT_SECRET);
    fs.writeFileSync(path.join(outside, "gone.log"), "x");
    fs.symlinkSync(path.join(outside, "kept.log"), path.join(outside, "inner-link"));
    const link = path.join(tmp, "link-to-outside");
    fs.symlinkSync(outside, link);

    const realRead = fs.readFileSync;
    const spy = vi.spyOn(fs, "readFileSync").mockImplementation(((p: string, o?: BufferEncoding) => {
      if (String(p).endsWith("gone.log")) throw Object.assign(new Error("gone"), { code: "ENOENT" });
      return realRead(p, o);
    }) as typeof fs.readFileSync);
    try {
      const r = scanForSecrets({ env, root, extra: [link] });
      expect(r).toMatchObject({ files: 1, skipped: 1, vanished: 1 });
      expect(r.secrets[0]?.places).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
    expect(() => scanForSecrets({ env, root, extra: [path.join(tmp, "no-such-path")] })).toThrow(/ENOENT/);
  });
  test("--client: finds any .env.local value in static files and prerendered pages, not in server code, and refuses an unfinished build", () => {
    const build = path.join(tmp, "build", ".next");
    const write = (f: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(build, f)), { recursive: true });
      fs.writeFileSync(path.join(build, f), text);
    };
    const all = { ...env, SUPABASE_URL: API, PREVIEW_CHECK_SECRET: "preview-check-secret-0123456789-abc", SOMETHING_NEW: "a value nobody listed", SHORT: "abc", SUPABASE_MEDIA_BUCKET: "pemira-media", NEXT_PUBLIC_ELECTION_ID: "election-1" };
    const scan = () => {
      const { secrets } = scanClientFiles({ env: all, names: Object.keys(all), build });
      return Object.fromEntries(secrets.filter((s) => s.places.length > 0).map((s) => [s.name, s.places]));
    };
    write("static/chunks/a.js", `x="pemira-media","election-1","abc"`);
    expect(scan).toThrow(/no finished production build/);
    write("BUILD_ID", "b");
    write("server/app/index.html", "<p>");
    write("server/app/api/route.js", JSON.stringify(all)); // server code may hold them
    expect(scan()).toEqual({});
    write("static/chunks/b.js", `fetch("${API}/storage", {k: ${JSON.stringify(all.SOMETHING_NEW)}})`);
    write("server/app/admin.rsc", `"${all.PREVIEW_CHECK_SECRET}"`);
    write("server/pages/500.html", `failed: connect ${HOST} as postgres.${REF} with ${encodeURIComponent(PASSWORD)}`);
    expect(scan()).toEqual({
      SUPABASE_URL: [".next/static/chunks/b.js"],
      SOMETHING_NEW: [".next/static/chunks/b.js"],
      PREVIEW_CHECK_SECRET: [".next/server/app/admin.rsc"],
      "DATABASE_URL password": [".next/server/pages/500.html"],
      "DATABASE_URL user": [".next/server/pages/500.html"],
      "DATABASE_URL host": [".next/server/pages/500.html"],
      "project ref of SUPABASE_URL": [".next/static/chunks/b.js", ".next/server/pages/500.html"],
    });
  });
  describe("forms a value can take", () => {
    const value = `a&b<c>"d'e/f+g=h%i\\j:k@l`;
    const [{ pattern }] = secretsOf({ JWT_SECRET: value });
    const each = (f: (c: string) => string) => [...value].map((c) => (/[a-z]/.test(c) ? c : f(c))).join("");
    const code = (c: string) => c.charCodeAt(0);
    test.each([
      ["as it is", value],
      ["JSON", JSON.stringify(value)],
      ["JSON inside JSON", JSON.stringify(JSON.stringify(value))],
      ["percent-encoded", encodeURIComponent(value)],
      ["percent-encoded in lower case", encodeURIComponent(value).toLowerCase()],
      ["percent-encoded twice", encodeURIComponent(encodeURIComponent(value))],
      ["HTML with names", each((c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#x27;" })[c] ?? c)],
      ["HTML with numbers", each((c) => `&#${code(c)};`)],
      ["HTML of JSON", JSON.stringify(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;")],
      ["\\u0026 for some characters, as Next writes page data", JSON.stringify(value).replace(/[&<>]/g, (c) => `\\u${code(c).toString(16).padStart(4, "0")}`)],
      ["\\u in capitals for all", each((c) => `\\u${code(c).toString(16).toUpperCase().padStart(4, "0")}`)],
      ["\\x", each((c) => `\\x${code(c).toString(16)}`)],
      ["base64", Buffer.from(value).toString("base64")],
      ["base64url", Buffer.from(value).toString("base64url")],
      ["base64 after one byte", Buffer.from(`:${value}`).toString("base64")],
      ["base64 after two bytes, more behind", Buffer.from(`k:${value}, and more`).toString("base64")],
      ["base64, percent-encoded", encodeURIComponent(Buffer.from(value).toString("base64"))],
    ])("%s", (_what, text) => {
      expect(pattern.test(`x="${text}"`)).toBe(true);
    });
    test("not another value", () => {
      for (const other of [value.slice(1), value.replace("&", "?"), value.replace("k@l", "k@m"), Buffer.from(value.slice(0, -4)).toString("base64")]) expect(pattern.test(other), other).toBe(false);
    });
  });
  test("--client: what was not searched is never reported as clean", () => {
    const build = path.join(tmp, "build-short", ".next");
    for (const [f, text] of [["static/a.js", "x"], ["server/app/index.html", "<p>"], ["BUILD_ID", "b"]]) {
      fs.mkdirSync(path.dirname(path.join(build, f)), { recursive: true });
      fs.writeFileSync(path.join(build, f), text);
    }
    const report = (all: Record<string, string>) => {
      const lines: string[] = [];
      const exit = reportClientScan((m) => void lines.push(m), scanClientFiles({ env: all, names: Object.keys(all), build }));
      return { exit, text: lines.join("\n") };
    };
    expect(report({ JWT_SECRET: env.JWT_SECRET, AUTH_PAIR_LIMIT: "5" })).toMatchObject({ exit: 0, text: expect.stringMatching(/clean$/) });
    // Too short to look for; a variable that only looks like a setting is not exempt.
    for (const short of [{ CRON_SECRET: "abc1234" }, { AUTH_KEY: "abc" }] as Record<string, string>[]) {
      const r = report({ JWT_SECRET: env.JWT_SECRET, ...short });
      expect(r.exit).toBe(2);
      expect(r.text).toMatch(/NOT searched/);
      expect(r.text).not.toMatch(/clean/);
    }
    fs.symlinkSync("a.js", path.join(build, "static/link.js"));
    expect(report({ JWT_SECRET: env.JWT_SECRET }).exit).toBe(2);
    fs.writeFileSync(path.join(build, "static/a.js"), env.JWT_SECRET);
    expect(report({ JWT_SECRET: env.JWT_SECRET, CRON_SECRET: "abc" }).exit).toBe(1);
  });
  test("a fingerprint is stable, short and not the value; a local database URL is no secret", () => {
    expect(fingerprint("a")).toMatch(/^[0-9a-f]{8}$/);
    expect(fingerprint("a")).toBe(fingerprint("a"));
    expect(fingerprint("a")).not.toBe(fingerprint("b"));
    expect(secretsOf({ DATABASE_URL: LOCAL })).toEqual([]);
  });
});
