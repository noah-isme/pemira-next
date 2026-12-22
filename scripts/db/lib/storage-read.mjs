// Read-only access to the app's Storage buckets, for db:backup:remote. The only requests are GET (bucket, object)
// and POST /object/list, which reads; nothing here can change or delete anything.
import { keyHeaders } from "./remote-env.mjs";

/** @typedef {import("./storage-admin.mjs").StorageTarget} StorageTarget */

const PAGE = 100;
const encodePath = (/** @type {string} */ p) => p.split("/").map(encodeURIComponent).join("/");

/** @param {StorageTarget} t @param {string} what @param {string} p @param {RequestInit} [init] */
async function request(t, what, p, init = {}) {
  const res = await fetch(`${t.url}/storage/v1${p}`, {
    ...init,
    headers: { ...keyHeaders(t.key), ...(init.body ? { "content-type": "application/json" } : {}) },
    signal: AbortSignal.timeout(60_000),
  });
  if (res.ok) return res;
  const body = await res.json().catch(() => ({}));
  throw new Error(`storage: ${what} failed: ${body.statusCode ?? res.status} ${body.code ?? body.error ?? ""} ${body.message ?? res.statusText}`);
}

/** A listing of a bucket that does not exist is empty, which would pass for "nothing to back up". @param {StorageTarget} t @param {string} bucket */
export async function requireBucket(t, bucket) {
  await (await request(t, `reading bucket ${bucket}`, `/bucket/${encodeURIComponent(bucket)}`)).arrayBuffer();
}

/**
 * Every object of a bucket, folders walked, by path.
 * @param {StorageTarget} t @param {string} bucket
 * @returns {Promise<string[]>}
 */
export async function listObjects(t, bucket) {
  /** @type {string[]} */
  const out = [];
  const folders = [""];
  while (folders.length > 0) {
    const prefix = /** @type {string} */ (folders.pop());
    for (let offset = 0; ; ) {
      const res = await request(t, `listing bucket ${bucket}`, `/object/list/${encodeURIComponent(bucket)}`, {
        method: "POST",
        body: JSON.stringify({ prefix, limit: PAGE, offset, sortBy: { column: "name", order: "asc" } }),
      });
      const page = /** @type {{ name: string, id: string | null }[]} */ (await res.json());
      for (const e of page) (e.id === null ? folders : out).push(prefix ? `${prefix}/${e.name}` : e.name);
      if (page.length === 0) break;
      offset += page.length;
    }
  }
  return out.sort();
}

/** @param {StorageTarget} t @param {string} bucket @param {string} path */
export async function downloadObject(t, bucket, path) {
  const res = await request(t, `downloading from bucket ${bucket}`, `/object/authenticated/${encodeURIComponent(bucket)}/${encodePath(path)}`);
  return { body: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get("content-type") ?? "application/octet-stream" };
}
