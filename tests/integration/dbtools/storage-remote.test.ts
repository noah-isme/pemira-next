/**
 * storage:provision:remote and the storage and Data API halves of access:check:remote (plan step 12), against the
 * storage stand-in started without buckets, and a minimal stand-in for the Data API.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { projectRoot } from "../../../scripts/db/lib/db.mjs";
import { checkDataApi } from "../../../scripts/db/lib/api-access.mjs";
import { bucketSpecs, probePrivateBuckets } from "../../../scripts/db/lib/storage-admin.mjs";

const KEY = "sb_secret_stub-test-key";
const BUCKETS = {
  SUPABASE_MEDIA_BUCKET: "pemira-media",
  SUPABASE_BRANDING_BUCKET: "pemira-branding",
  SUPABASE_SIGNATURE_BUCKET: "pemira-signatures",
  SUPABASE_IMPORT_BUCKET: "pemira-imports",
};
let url = "";
let proc: ChildProcess;

beforeAll(async () => {
  const port = await new Promise<number>((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
  proc = spawn(process.execPath, ["tests/e2e/support/supabase-stub.mjs", String(port), "--buckets", "db/storage/buckets.json", "--no-buckets", "--secret", KEY], {
    cwd: projectRoot,
    env: { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve) => proc.stdout!.on("data", (c) => String(c).includes("listening") && resolve()));
  url = `http://127.0.0.1:${port}`;
});
afterAll(() => {
  proc?.kill();
});

function provision(...args: string[]) {
  const r = spawnSync(process.execPath, ["scripts/db/storage-remote.mjs", "--rehearse-local", ...args], {
    cwd: projectRoot,
    encoding: "utf8",
    env: { PATH: process.env.PATH, SUPABASE_URL: url, SUPABASE_SECRET_KEY: KEY, ...BUCKETS } as unknown as NodeJS.ProcessEnv,
  });
  return { status: r.status, out: r.stdout + r.stderr };
}
const admin = async (method: string, p: string, body?: unknown) =>
  (await fetch(`${url}/storage/v1${p}`, { method, headers: { apikey: KEY, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined })).json();

describe("storage:provision:remote", () => {
  test("reports without --apply, creates with it, then has nothing to do", async () => {
    const dry = provision();
    expect(dry.status).toBe(1);
    expect(dry.out.match(/missing \(created with --apply\)/g)).toHaveLength(4);
    expect(await admin("GET", "/bucket")).toEqual([]);

    const wet = provision("--apply");
    expect(wet.status).toBe(0);
    expect(await admin("GET", "/bucket")).toEqual([
      { id: "pemira-media", name: "pemira-media", public: true, file_size_limit: 3145728, allowed_mime_types: ["image/png", "image/jpeg", "image/webp", "application/pdf"] },
      { id: "pemira-branding", name: "pemira-branding", public: true, file_size_limit: 2097152, allowed_mime_types: ["image/png", "image/jpeg", "image/webp"] },
      { id: "pemira-signatures", name: "pemira-signatures", public: false, file_size_limit: 51200, allowed_mime_types: ["image/png"] },
      { id: "pemira-imports", name: "pemira-imports", public: false, file_size_limit: 10485760, allowed_mime_types: ["text/csv"] },
    ]);
    const again = provision("--apply");
    expect(again.status).toBe(0);
    expect(again.out.match(/as configured/g)).toHaveLength(4);
    expect(wet.out + dry.out).not.toContain(KEY);
  });

  test("a private bucket found public is reported, and corrected only with --update", async () => {
    await admin("PUT", "/bucket/pemira-signatures", { public: true, file_size_limit: null });
    const r = provision("--apply");
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/signatures .*DIFFERS: public: true -> false; file_size_limit: none -> 51200/);
    expect((await admin("GET", "/bucket/pemira-signatures")).public).toBe(true);
    expect(provision("--apply", "--update").status).toBe(0);
    expect((await admin("GET", "/bucket/pemira-signatures")).public).toBe(false);
  });

  test("--update alone is refused", () => {
    expect(provision("--update").status).toBe(2);
  });
});

describe("the storage probe of access:check:remote", () => {
  const run = async () => {
    const failed: string[] = [];
    let n = 0;
    await probePrivateBuckets({ url, key: KEY }, bucketSpecs(BUCKETS), {
      publishableKey: "sb_publishable_x",
      origin: "http://127.0.0.1:3000",
      check: (name, ok) => {
        n++;
        if (!ok) failed.push(name);
      },
    });
    return { n, failed };
  };
  test("passes on the provisioned private buckets and removes its objects", async () => {
    const { n, failed } = await run();
    expect(failed).toEqual([]);
    expect(n).toBe(26);
    expect(await (await fetch(`${url}/__uploads`)).json()).toEqual([]);
  });
  test("fails when a bucket that must be private is public", async () => {
    await admin("PUT", "/bucket/pemira-imports", { public: true });
    expect((await run()).failed).toEqual(["imports: GET /object/public/... without a key fails", "imports: GET /object/public/... with the publishable key fails"]);
    await admin("PUT", "/bucket/pemira-imports", { public: false });
  });
});

describe("the Data API check of access:check:remote", () => {
  const run = async (answer: (method: string, path: string) => number) => {
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? ""}`.trim());
      res.writeHead(answer(req.method!, req.url!), { "content-type": "application/json" });
      res.end(JSON.stringify({ code: "42501" }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const failed: string[] = [];
    try {
      await checkDataApi({
        url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
        key: "sb_publishable_x",
        tables: [{ name: "votes", key: "id" }],
        check: (name, ok) => void (ok || failed.push(name)),
      });
    } finally {
      server.close();
    }
    return { seen, failed };
  };
  const settings = (path: string) => path.startsWith("/auth/v1/settings");

  test("passes when every table request is refused, with requests that could change nothing", async () => {
    const { seen, failed } = await run((_m, p) => (settings(p) ? 200 : 401));
    expect(failed).toEqual([]);
    expect(seen).toEqual(["GET /auth/v1/settings", "GET /rest/v1/votes?limit=0", "DELETE /rest/v1/votes?id=is.null"]);
  });
  test("fails when a table answers, when the key itself is invalid, and when the service is only down", async () => {
    expect((await run((m, p) => (settings(p) || m === "GET" ? 200 : 401))).failed).toEqual(["read votes refused"]);
    expect((await run(() => 401)).failed).toEqual(["the publishable key is accepted by the project"]);
    expect((await run((_m, p) => (settings(p) ? 200 : 503))).failed).toEqual(["read votes refused", "write votes refused"]);
  });
});
