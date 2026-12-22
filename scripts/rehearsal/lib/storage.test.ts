// @vitest-environment node
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appBuckets, divide, isOwn, StorageAdmin, unrecorded, type Manifest } from "./storage";

const id = "3f2a1b0c-1111-4222-8333-444455556666";
const m: Manifest = {
  electionId: 1, candidateIds: [4, 5],
  objects: [`signatures/1/${id}.png`, "media/candidates/4/profile_0123456789.png", `imports/elections/1/${id}.csv`, "signatures/notes.txt", `signatures/2/${id}.png`, "media/candidates/9/profile_0123456789.png", `branding/1/${id}.png`],
};
const env = { SUPABASE_MEDIA_BUCKET: "pemira-media", SUPABASE_BRANDING_BUCKET: "pemira-branding", SUPABASE_SIGNATURE_BUCKET: "pemira-signatures", SUPABASE_IMPORT_BUCKET: "pemira-imports" };
afterEach(() => vi.unstubAllGlobals());

describe("which stored objects are the rehearsal's own", () => {
  it.each([["signatures", `1/${id}.png`], ["media", "candidates/4/profile_0123456789.png"], ["imports", `elections/1/${id}.csv`]])("%s/%s: in the manifest and named by the app", (role, path) => {
    expect(isOwn({ role, path }, m)).toBe(true);
  });
  it.each([
    ["signatures", `1/${id.replace("3f", "4f")}.png`, "right name, not in the manifest"],
    ["signatures", "notes.txt", "in the manifest, not a name of the app"],
    ["signatures", `2/${id}.png`, "another election"],
    ["media", "candidates/9/profile_0123456789.png", "another candidate"],
    ["branding", `1/${id}.png`, "the rehearsal writes no branding"],
    ["media", `1/${id}.png`, "the same path in another bucket"],
  ])("%s/%s is not: %s", (role, path) => {
    expect(isOwn({ role, path }, m)).toBe(false);
  });
  it("nothing is, before the rehearsal has made its election", () => {
    const o = { role: "signatures", path: `1/${id}.png`, bytes: 1 };
    expect(divide([o], { ...m, electionId: null })).toEqual({ own: [], foreign: [o] });
    expect(isOwn({ role: "media", path: "candidates//profile_0123456789.png" }, { ...m, candidateIds: [], objects: ["media/candidates//profile_0123456789.png"] })).toBe(false);
  });
});

describe("files an interrupted command did not write down", () => {
  const lost = { role: "signatures", path: `1/${id.replace("3f", "4f")}.png`, bytes: 1 };
  const other = { role: "signatures", path: `2/${id.replace("3f", "4f")}.png`, bytes: 1 };
  it("are taken by their name while the pass began empty and its election is there", () => {
    expect(unrecorded([lost, other, { role: "signatures", path: "real.png", bytes: 1 }], m, true, true)).toEqual([lost]);
  });
  it("are not once the database is emptied, nor when the buckets were not seen empty at the start", () => {
    expect(unrecorded([lost], m, true, false)).toEqual([]);
    expect(unrecorded([lost], m, false, true)).toEqual([]);
  });
});

describe("requests to Storage", () => {
  it("does not carry the secret key along a redirect", async () => {
    const seen: string[] = [];
    const other = http.createServer((q, r) => (seen.push(String(q.headers.apikey)), r.end("[]")));
    await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
    const at = (s: http.Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    const storage = http.createServer((_q, r) => r.writeHead(307, { location: `${at(other)}/x` }).end());
    await new Promise<void>((r) => storage.listen(0, "127.0.0.1", r));
    try {
      await expect(new StorageAdmin({ rehearse: true, env: { ...env, SUPABASE_URL: at(storage), SUPABASE_SECRET_KEY: "local-test-key" } }).list()).rejects.toThrow();
      expect(seen).toEqual([]);
    } finally {
      for (const s of [storage, other]) s.close().closeAllConnections();
    }
  });
  it("refuses a configuration that names the user's bucket", () => {
    expect(appBuckets(env).map((b) => b.name)).not.toContain("pemira");
    expect(() => appBuckets({ ...env, SUPABASE_IMPORT_BUCKET: "pemira" })).toThrow(/pemira/);
  });
  it("sends no delete when one of the objects is foreign", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const admin = new StorageAdmin({ rehearse: true, env: { ...env, SUPABASE_URL: "http://127.0.0.1:18098", SUPABASE_SECRET_KEY: "local-test-key" } });
    await expect(admin.remove([{ role: "signatures", path: `1/${id}.png`, bytes: 1 }, { role: "signatures", path: "real.png", bytes: 1 }], m)).rejects.toThrow(/not the rehearsal's own/);
    expect(fetch).not.toHaveBeenCalled();
  });
});
