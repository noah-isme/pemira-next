// Bucket administration over the Storage REST API (supabase/storage: GET|PUT /bucket/{id}, POST /bucket), from
// db/storage/buckets.json, and the probe that private buckets are private. Bucket names come from the variables
// named in the file, as in the app.
import fs from "node:fs";
import path from "node:path";
import { projectRoot } from "./db.mjs";
import { keyHeaders, RemoteConfigError, requireVar } from "./remote-env.mjs";

/** @typedef {{ role: string, name: string, public: boolean, fileSizeLimit: number, allowedMimeTypes: string[] }} BucketSpec */
/** @typedef {{ url: string, key: string }} StorageTarget */

/** @param {Record<string, string | undefined>} env @returns {BucketSpec[]} */
export function bucketSpecs(env) {
  const cfg = JSON.parse(fs.readFileSync(path.join(projectRoot, "db/storage/buckets.json"), "utf8"));
  const specs = Object.entries(cfg.buckets).map(([role, /** @type {any} */ b]) => ({
    role, name: requireVar(env, b.env), public: b.public, fileSizeLimit: b.fileSizeLimit, allowedMimeTypes: b.allowedMimeTypes,
  }));
  if (new Set(specs.map((s) => s.name)).size !== specs.length) throw new RemoteConfigError("two SUPABASE_*_BUCKET variables name the same bucket");
  return specs;
}

const base = (/** @type {StorageTarget} */ t) => `${t.url}/storage/v1`;
const encodePath = (/** @type {string} */ p) => p.split("/").map(encodeURIComponent).join("/");
const timeout = () => AbortSignal.timeout(20_000);

/** The status the service means: errors may arrive as HTTP 400 with the real status in `statusCode`. @param {Response} res */
async function errorOf(res) {
  const body = await res.json().catch(() => ({}));
  const meant = Number(body.statusCode);
  return { status: meant >= 400 ? meant : res.status, text: `${body.code ?? body.error ?? "error"}: ${body.message ?? res.statusText}` };
}

/** @param {StorageTarget} t @param {string} method @param {string} p @param {unknown} [body] @returns {Promise<any>} null on 404 */
async function admin(t, method, p, body) {
  const res = await fetch(`${base(t)}${p}`, {
    method,
    headers: { ...keyHeaders(t.key), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: timeout(),
  });
  if (res.ok) return res.json();
  const e = await errorOf(res);
  if (method === "GET" && e.status === 404) return null;
  throw new Error(`storage ${method} failed: ${e.status} ${e.text}`);
}

const wanted = (/** @type {BucketSpec} */ s) => ({ public: s.public, file_size_limit: s.fileSizeLimit, allowed_mime_types: s.allowedMimeTypes });

/** @param {BucketSpec} s @param {any} have @returns {string[]} settings of the existing bucket that differ */
export function bucketDifferences(s, have) {
  const w = wanted(s);
  const list = (/** @type {string[] | null | undefined} */ l) => [...(l ?? [])].sort().join(" ") || "any";
  const out = [];
  if (have.public !== w.public) out.push(`public: ${have.public} -> ${w.public}`);
  if (Number(have.file_size_limit ?? 0) !== w.file_size_limit) out.push(`file_size_limit: ${have.file_size_limit ?? "none"} -> ${w.file_size_limit}`);
  if (list(have.allowed_mime_types) !== list(w.allowed_mime_types)) out.push(`allowed_mime_types: ${list(have.allowed_mime_types)} -> ${list(w.allowed_mime_types)}`);
  return out;
}

/**
 * Creates missing buckets, and with `update` corrects existing ones; never deletes. Reads each bucket back.
 * @param {StorageTarget} t @param {BucketSpec[]} specs
 * @param {{ apply: boolean, update: boolean, say: (m: string) => void }} o
 * @returns {Promise<boolean>} true when every bucket is as configured
 */
export async function provisionBuckets(t, specs, { apply, update, say }) {
  let ok = true;
  for (const s of specs) {
    const p = `/bucket/${encodeURIComponent(s.name)}`;
    const label = `${s.role} (${s.name}, ${s.public ? "public" : "private"}, ${s.fileSizeLimit} bytes, ${s.allowedMimeTypes.join(" ")})`;
    const have = await admin(t, "GET", p);
    const diffs = have ? bucketDifferences(s, have) : [];
    if (have && diffs.length === 0) {
      say(`${label}: as configured`);
      continue;
    }
    if (!apply || (have && !update)) {
      ok = false;
      say(`${label}: ${have ? `DIFFERS: ${diffs.join("; ")} (corrected with --apply --update)` : "missing (created with --apply)"}`);
      continue;
    }
    if (have) await admin(t, "PUT", p, wanted(s));
    else await admin(t, "POST", "/bucket", { id: s.name, name: s.name, ...wanted(s) });
    const now = await admin(t, "GET", p);
    const left = now ? bucketDifferences(s, now) : ["missing"];
    if (left.length > 0) ok = false;
    say(`${label}: ${have ? "updated" : "created"}${left.length > 0 ? `, but reads back different: ${left.join("; ")}` : ""}`);
  }
  return ok;
}

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

/**
 * WRITES one small object to each private bucket and removes it again. Checks that it can be read with the
 * secret key and not without a key or with the publishable one, that the limits hold, and that a signed upload
 * URL works for a request carrying the app's origin.
 * @param {StorageTarget} t @param {BucketSpec[]} specs
 * @param {{ publishableKey: string, origin: string, check: (name: string, ok: boolean, detail?: string) => void,
 *   browserPut?: (url: string, contentType: string) => Promise<number> }} o browserPut: see openBrowserOn
 */
export async function probePrivateBuckets(t, specs, { publishableKey, origin, check, browserPut }) {
  for (const s of specs.filter((x) => !x.public)) {
    const bucket = encodeURIComponent(s.name);
    const type = s.allowedMimeTypes[0];
    const content = type === "image/png" ? PNG : Buffer.from("probe\n");
    const stem = `pemira-probe/${crypto.randomUUID()}`;
    const [direct, signed] = [`${stem}-a`, `${stem}-b`];
    /** Objects known to be stored: each must come back from the DELETE. @type {string[]} */
    const stored = [];
    const put = async (/** @type {string} */ object, /** @type {Buffer} */ body, /** @type {string} */ contentType) => {
      const res = await fetch(`${base(t)}/object/${bucket}/${encodePath(object)}`, {
        method: "POST", headers: { ...keyHeaders(t.key), "content-type": contentType }, body: new Uint8Array(body), signal: timeout(),
      });
      if (res.ok) {
        stored.push(object);
        return 200;
      }
      return (await errorOf(res)).status;
    };
    const get = async (/** @type {string} */ prefix, /** @type {Record<string, string>} */ headers) => {
      const res = await fetch(`${base(t)}/${prefix}/${bucket}/${encodePath(direct)}`, { headers, signal: timeout() });
      await res.arrayBuffer();
      return res.status;
    };
    try {
      const up = await put(direct, content, type);
      check(`${s.role}: upload with the secret key`, up === 200, String(up));
      const own = await get("object/authenticated", keyHeaders(t.key));
      check(`${s.role}: the object exists (read with the secret key)`, own === 200, String(own));
      for (const [who, headers] of /** @type {const} */ ([["without a key", {}], ["with the publishable key", keyHeaders(publishableKey)]])) {
        for (const prefix of ["object/public", "object/authenticated", "object"]) {
          const st = await get(prefix, headers);
          check(`${s.role}: GET /${prefix}/... ${who} fails`, st >= 400 && st < 500 && st !== 429, String(st));
        }
      }
      const wrong = await put(`${stem}-c`, content, "application/x-probe");
      check(`${s.role}: another content type is refused`, wrong === 415, String(wrong));
      const big = await put(`${stem}-d`, Buffer.alloc(s.fileSizeLimit + 1), type);
      check(`${s.role}: one byte over ${s.fileSizeLimit} is refused`, big === 413, String(big));

      const { url } = await admin(t, "POST", `/object/upload/sign/${bucket}/${encodePath(signed)}`, {});
      const pre = await fetch(`${base(t)}${url}`, {
        method: "OPTIONS", headers: { origin, "access-control-request-method": "PUT", "access-control-request-headers": "content-type" }, signal: timeout(),
      });
      const allow = pre.headers.get("access-control-allow-origin");
      check(`${s.role}: preflight for a signed upload from the app's origin`, pre.ok && (allow === "*" || allow === origin), `${pre.status}, allow-origin ${allow === "*" ? "*" : allow === origin ? "echoed" : "other or none"}`);
      const res = await fetch(`${base(t)}${url}`, { method: "PUT", headers: { origin, "content-type": type }, body: new Uint8Array(content), signal: timeout() });
      if (res.ok) stored.push(signed);
      check(`${s.role}: upload to the signed URL without a key`, res.ok, String(res.status));
      if (browserPut) {
        const again = await admin(t, "POST", `/object/upload/sign/${bucket}/${encodePath(`${stem}-e`)}`, {});
        const st = await browserPut(`${base(t)}${again.url}`, type);
        if (st === 200) stored.push(`${stem}-e`);
        check(`${s.role}: Chromium on the app's origin uploads to a signed URL`, st === 200, st === 0 ? "blocked by the browser (CORS) or no answer" : String(st));
      }
    } finally {
      const removed = await admin(t, "DELETE", `/object/${bucket}`, { prefixes: ["a", "b", "c", "d", "e"].map((x) => `${stem}-${x}`) })
        .then((/** @type {{ name: string }[]} */ l) => l.map((o) => o.name), () => []);
      const left = stored.filter((o) => !removed.includes(o));
      check(`${s.role}: probe objects removed`, left.length === 0, left.length === 0 ? `${removed.length} reported deleted` : `${left.length} not reported deleted; remove pemira-probe/ in the dashboard`);
    }
  }
}

/**
 * A Chromium page whose origin is the app's, so that the browser's own cross-origin rules apply to its requests.
 * The page itself is answered locally: nothing needs to run at that origin.
 * @param {string} origin
 * @returns {Promise<{ put: (url: string, contentType: string) => Promise<number>, close: () => Promise<void> }>}
 */
export async function openBrowserOn(origin) {
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch();
  // Chromium also asks before a page may reach the local network. That concerns only a rehearsal (the stand-in is
  // on 127.0.0.1); the project's address is public, and cross-origin rules are not affected.
  const page = await (await browser.newContext({ permissions: ["local-network-access"] })).newPage();
  await page.route(`${origin}/**`, (r) => r.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
  await page.goto(`${origin}/`);
  return {
    put: (url, contentType) =>
      page.evaluate(
        ([u, type]) => fetch(u, { method: "PUT", headers: { "content-type": type }, body: "probe" }).then((r) => r.status, () => 0),
        [url, contentType],
      ),
    close: () => browser.close(),
  };
}
