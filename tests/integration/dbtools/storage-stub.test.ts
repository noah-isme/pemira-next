/**
 * The storage stand-in (tests/e2e/support/supabase-stub.mjs) in configured mode: the limits of
 * db/storage/buckets.json, enforced like supabase/storage does, and nothing more. The browser upload from the
 * app's origin is covered by tests/e2e/next/00-stack.spec.ts (real Chromium, CORS).
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { projectRoot } from "../../../scripts/db/lib/db.mjs";

const cfg = JSON.parse(fs.readFileSync(path.join(projectRoot, "db/storage/buckets.json"), "utf8")).buckets;
const KEY = "stub-test-key";
const APP_ORIGIN = "http://127.0.0.1:3107";
let base = "";
let proc: ChildProcess;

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
  base = `http://127.0.0.1:${port}/storage/v1`;
});
afterAll(() => {
  proc?.kill();
});

const auth = { authorization: `Bearer ${KEY}` };
const imports = cfg.imports.default as string;
const signatures = cfg.signatures.default as string;
const media = cfg.media.default as string;

async function put(bucket: string, key: string, body: BodyInit, contentType: string, extra: Record<string, string> = {}) {
  const r = await fetch(`${base}/object/${bucket}/${key}`, { method: "POST", headers: { ...auth, "content-type": contentType, ...extra }, body });
  return { status: r.status, body: await r.json() };
}

describe("bucket limits", () => {
  test("an oversized roll CSV is refused like Supabase: HTTP 400, statusCode 413", async () => {
    const r = await put(imports, "big.csv", Buffer.alloc(cfg.imports.fileSizeLimit + 1, 97), "text/csv");
    expect(r).toEqual({ status: 400, body: { statusCode: "413", code: "EntityTooLarge", error: "EntityTooLarge", message: "The object exceeded the maximum allowed size" } });
  });
  test("a roll at exactly the limit is accepted", async () => {
    const r = await put(imports, "exact.csv", Buffer.alloc(cfg.imports.fileSizeLimit, 97), "text/csv");
    expect(r.status).toBe(200);
  });
  test("a wrong content type is refused: statusCode 415", async () => {
    const r = await put(imports, "x.xlsx", "a,b\n", "application/vnd.ms-excel");
    expect(r).toEqual({ status: 400, body: { statusCode: "415", code: "InvalidMimeType", error: "InvalidMimeType", message: "mime type application/vnd.ms-excel is not supported" } });
  });
  test("content-type parameters are ignored (text/csv; charset=utf-8 is text/csv)", async () => {
    expect((await put(imports, "p.csv", "a,b\n", "text/csv; charset=utf-8")).status).toBe(200);
  });
  test("a missing content type counts as application/octet-stream and is refused", async () => {
    const r = await fetch(`${base}/object/${imports}/none.csv`, { method: "POST", headers: auth, body: new Uint8Array([97]) });
    expect((await r.json()).message).toBe("mime type application/octet-stream is not supported");
  });
  test("multipart: the contentType field decides, and is checked", async () => {
    const ok = new FormData();
    ok.append("cacheControl", "3600");
    ok.append("", new Blob(["a,b\n"], { type: "application/vnd.ms-excel" }), "roll.csv");
    ok.append("contentType", "text/csv");
    expect((await fetch(`${base}/object/${imports}/mp.csv`, { method: "POST", headers: auth, body: ok })).status).toBe(200);
    const bad = new FormData();
    bad.append("", new Blob(["a,b\n"], { type: "application/vnd.ms-excel" }), "roll.csv");
    const r = await fetch(`${base}/object/${imports}/mp2.csv`, { method: "POST", headers: auth, body: bad });
    expect((await r.json()).statusCode).toBe("415");
  });
  test("signature: 50 KB PNG only", async () => {
    expect((await put(signatures, "s.png", Buffer.alloc(cfg.signatures.fileSizeLimit + 1), "image/png")).body.statusCode).toBe("413");
    expect((await put(signatures, "s.jpg", Buffer.alloc(10), "image/jpeg")).body.statusCode).toBe("415");
    expect((await put(signatures, "s.png", Buffer.alloc(10), "image/png")).status).toBe(200);
  });
  test("an existing object is not overwritten without x-upsert", async () => {
    expect((await put(media, "a.png", Buffer.alloc(10), "image/png")).status).toBe(200);
    expect((await put(media, "a.png", Buffer.alloc(10), "image/png")).body.statusCode).toBe("409");
    expect((await put(media, "a.png", Buffer.alloc(10), "image/png", { "x-upsert": "true" })).status).toBe(200);
  });
  test("an unknown bucket and a missing key are refused", async () => {
    expect((await put("nope", "a.png", Buffer.alloc(1), "image/png")).body.statusCode).toBe("404");
    const r = await fetch(`${base}/object/${media}/x.png`, { method: "POST", headers: { "content-type": "image/png" }, body: Buffer.alloc(1) });
    expect((await r.json()).statusCode).toBe("403");
  });
});

describe("signed upload URL and reads", () => {
  test("sign with the key, upload without it, read back with the key; public read refused for a private bucket", async () => {
    const s = await fetch(`${base}/object/upload/sign/${imports}/rolls/1.csv`, { method: "POST", headers: auth });
    const { url, token } = await s.json();
    expect(url).toBe(`/object/upload/sign/${imports}/rolls/1.csv?token=${token}`);
    const up = await fetch(`${base}${url}`, { method: "PUT", headers: { "content-type": "text/csv" }, body: "nim,name\n1,A\n" });
    expect(up.status).toBe(200);
    expect((await up.json()).Key).toBe(`${imports}/rolls/1.csv`);
    const wrongType = await fetch(`${base}/object/upload/sign/${imports}/rolls/2.csv?token=${token}`, { method: "PUT", headers: { "content-type": "text/csv" }, body: "x" });
    expect((await wrongType.json()).code).toBe("InvalidSignature"); // a token is for one path only
    const read = await fetch(`${base}/object/authenticated/${imports}/rolls/1.csv`, { headers: auth });
    expect(await read.text()).toBe("nim,name\n1,A\n");
    const pub = await fetch(`${base}/object/public/${imports}/rolls/1.csv`);
    expect(pub.status).toBe(400);
  });
  test("CORS: a preflight from the app's origin is answered and the origin is echoed", async () => {
    const r = await fetch(`${base}/object/upload/sign/${imports}/x.csv?token=t`, {
      method: "OPTIONS",
      headers: { origin: APP_ORIGIN, "access-control-request-method": "PUT", "access-control-request-headers": "content-type,x-upsert" },
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe(APP_ORIGIN);
    expect(r.headers.get("access-control-allow-headers")).toBe("content-type,x-upsert");
  });
});
