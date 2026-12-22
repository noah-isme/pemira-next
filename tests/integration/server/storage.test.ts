/**
 * src/server/storage.ts against the local stand-in (tests/e2e/support/supabase-stub.mjs, configured with
 * db/storage/buckets.json): the same REST calls the app makes against Supabase Storage.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { projectRoot } from "../../../scripts/db/lib/db.mjs";

const { StorageClient, StorageError } = await import("@/server/storage");
const cfg = JSON.parse(fs.readFileSync(path.join(projectRoot, "db/storage/buckets.json"), "utf8")).buckets;
const KEY = "sb_secret_storage-client-test";
let proc: ChildProcess;
let base = "";
let client: InstanceType<typeof StorageClient>;
const buckets = { media: cfg.media.default, branding: cfg.branding.default, signatures: cfg.signatures.default, imports: cfg.imports.default };

beforeAll(async () => {
  const port = await new Promise<number>((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
  proc = spawn(process.execPath, ["tests/e2e/support/supabase-stub.mjs", String(port), "--buckets", "db/storage/buckets.json", "--secret", KEY], {
    cwd: projectRoot,
    env: { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve) => proc.stdout!.on("data", (c) => String(c).includes("listening") && resolve()));
  base = `http://127.0.0.1:${port}`;
  client = new StorageClient({ url: base, key: KEY, buckets });
});
afterAll(() => {
  proc?.kill();
});

const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

describe("storage client", () => {
  test("upload, download (service key), public URL, remove", async () => {
    await client.upload("media", "candidates/1/profile.png", png, "image/png", { upsert: true });
    const o = await client.download("media", "candidates/1/profile.png");
    expect(o?.contentType).toBe("image/png");
    expect(Buffer.from(o!.body).equals(png)).toBe(true);
    const pub = await fetch(client.publicUrl("media", "candidates/1/profile.png"));
    expect(pub.status).toBe(200);
    expect(await client.remove("media", ["candidates/1/profile.png", "candidates/1/none.png"])).toEqual(["candidates/1/profile.png"]);
    expect(await client.download("media", "candidates/1/profile.png")).toBeNull();
  });

  test("a private bucket: no public read, a signed URL works without the key", async () => {
    await client.upload("signatures", "e1/v1.png", png, "image/png");
    const pub = await fetch(`${base}/storage/v1/object/public/${buckets.signatures}/e1/v1.png`);
    expect(pub.ok).toBe(false);
    const signed = await client.createSignedUrl("signatures", "e1/v1.png", 60);
    const r = await fetch(signed);
    expect(r.status).toBe(200);
    expect(Buffer.from(await r.arrayBuffer()).equals(png)).toBe(true);
  });

  test("a signed upload URL takes a browser-style PUT of a CSV; the bucket's type and size limits apply", async () => {
    const { url } = await client.createSignedUploadUrl("imports", "e1/roll-abc.csv");
    const ok = await fetch(url, { method: "PUT", headers: { "content-type": "text/csv" }, body: "nim,name\n2000000001,Contoh\n" });
    expect(ok.status).toBe(200);
    const o = await client.download("imports", "e1/roll-abc.csv");
    expect(Buffer.from(o!.body).toString()).toContain("2000000001");
    await expect(client.upload("imports", "e1/x.xlsx", Buffer.from("x"), "application/vnd.ms-excel")).rejects.toMatchObject({ status: 415, code: "InvalidMimeType" });
    await expect(client.upload("signatures", "e1/big.png", Buffer.alloc(cfg.signatures.fileSizeLimit + 1), "image/png")).rejects.toMatchObject({ status: 413 });
    // no overwrite unless asked
    await expect(client.upload("imports", "e1/roll-abc.csv", Buffer.from("a"), "text/csv")).rejects.toMatchObject({ status: 409 });
  });

  test("a wrong key is refused; bad object paths never leave the process", async () => {
    const wrong = new StorageClient({ url: base, key: "sb_secret_wrong", buckets });
    await expect(wrong.upload("media", "a.png", png, "image/png")).rejects.toBeInstanceOf(StorageError);
    for (const p of ["../x", "/abs", "a//b", "a/./b", ""]) expect(() => client.publicUrl("media", p)).toThrow(RangeError);
  });

  test("a new-style secret key is sent as apikey only; a legacy JWT key in both headers", async () => {
    const seen: Headers[] = [];
    const spy: typeof fetch = async (_u, init) => {
      seen.push(new Headers(init?.headers));
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    };
    await new StorageClient({ url: base, key: "sb_secret_abc", buckets, fetch: spy }).remove("media", ["a"]);
    await new StorageClient({ url: base, key: "eyJhbGciOi.legacy.jwt", buckets, fetch: spy }).remove("media", ["a"]);
    expect([seen[0].get("apikey"), seen[0].get("authorization")]).toEqual(["sb_secret_abc", null]);
    expect([seen[1].get("apikey"), seen[1].get("authorization")]).toEqual(["eyJhbGciOi.legacy.jwt", "Bearer eyJhbGciOi.legacy.jwt"]);
  });
});
