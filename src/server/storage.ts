import "server-only";
import { getServerEnv } from "@/env/server";

/**
 * Supabase Storage over its REST API (`${SUPABASE_URL}/storage/v1`), with `fetch` only: no SDK, one storage
 * mechanism for every file (plan C6). Works unchanged against the local stand-in
 * `tests/e2e/support/supabase-stub.mjs` (configured mode), which implements the same endpoints and limits.
 *
 * Buckets (db/storage/buckets.json): media and branding are public; signatures and roll imports are private.
 * Keys: a new-style secret key (`sb_secret_...`) is not a JWT and goes only in the `apikey` header; a legacy
 * service-role JWT goes in both `apikey` and `Authorization: Bearer`, as supabase-js sends it.
 */
export type BucketName = "media" | "branding" | "signatures" | "imports";

export class StorageError extends Error {
  /** HTTP status the storage service means (its body's `statusCode`, else the response status). */
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(`storage: ${status} ${code}: ${message}`);
    this.name = "StorageError";
    this.status = status;
    this.code = code;
  }
}

export type StorageConfig = { url: string; key: string; buckets: Record<BucketName, string>; fetch?: typeof fetch };

export function storageConfigFromEnv(): StorageConfig {
  const env = getServerEnv();
  return {
    url: env.SUPABASE_URL,
    key: env.SUPABASE_SECRET_KEY,
    buckets: {
      media: env.SUPABASE_MEDIA_BUCKET,
      branding: env.SUPABASE_BRANDING_BUCKET,
      signatures: env.SUPABASE_SIGNATURE_BUCKET,
      imports: env.SUPABASE_IMPORT_BUCKET,
    },
  };
}

/** An object path inside a bucket: relative, no `..`, no leading slash, no control characters. */
export function assertObjectPath(path: string): string {
  if (!path || path.length > 512 || path.startsWith("/") || path.split("/").some((s) => s === "" || s === "." || s === "..") || /[\u0000-\u001f\\]/.test(path)) {
    throw new RangeError(`invalid storage object path ${JSON.stringify(path)}`);
  }
  return path;
}

const encodePath = (p: string) => p.split("/").map(encodeURIComponent).join("/");

const LIST_PAGE = 1000;

export type StoredObject = { body: ArrayBuffer; contentType: string; size: number };

export class StorageClient {
  readonly #base: string;
  readonly #key: string;
  readonly #fetch: typeof fetch;
  readonly buckets: Record<BucketName, string>;

  constructor(cfg: StorageConfig) {
    this.#base = `${cfg.url.replace(/\/+$/, "")}/storage/v1`;
    this.#key = cfg.key;
    this.#fetch = cfg.fetch ?? fetch;
    this.buckets = cfg.buckets;
  }

  #auth(): Record<string, string> {
    return this.#key.startsWith("sb_") ? { apikey: this.#key } : { apikey: this.#key, authorization: `Bearer ${this.#key}` };
  }

  #objectUrl(prefix: string, bucket: BucketName, path: string) {
    return `${this.#base}/${prefix}${prefix ? "/" : ""}${encodeURIComponent(this.buckets[bucket])}/${encodePath(assertObjectPath(path))}`;
  }

  async #call(url: string, init: RequestInit): Promise<Response> {
    const res = await this.#fetch(url, { ...init, headers: { ...this.#auth(), ...(init.headers as Record<string, string> | undefined) }, cache: "no-store" });
    if (!res.ok) throw await toStorageError(res);
    return res;
  }

  /** Upload bytes (server-side: logos, candidate media, signatures). `upsert` replaces an existing object. */
  async upload(bucket: BucketName, path: string, body: ArrayBuffer | Uint8Array | Blob, contentType: string, opts: { upsert?: boolean } = {}): Promise<{ key: string }> {
    const res = await this.#call(this.#objectUrl("object", bucket, path), {
      method: "POST",
      headers: { "content-type": contentType, "x-upsert": opts.upsert ? "true" : "false" },
      body: body as BodyInit,
    });
    const j = (await res.json()) as { Key?: string };
    return { key: j.Key ?? `${this.buckets[bucket]}/${path}` };
  }

  /** Read an object with the service key (private or public bucket). `null` when it does not exist. */
  async download(bucket: BucketName, path: string): Promise<StoredObject | null> {
    try {
      const res = await this.#call(this.#objectUrl("object/authenticated", bucket, path), { method: "GET" });
      const body = await res.arrayBuffer();
      return { body, contentType: res.headers.get("content-type") ?? "application/octet-stream", size: body.byteLength };
    } catch (e) {
      if (e instanceof StorageError && e.status === 404) return null;
      throw e;
    }
  }

  /** Everything directly under `prefix`: objects, and folders (those have no `createdAt`). */
  async list(bucket: BucketName, prefix: string): Promise<{ name: string; createdAt: Date | null }[]> {
    assertObjectPath(prefix);
    const out: { name: string; createdAt: Date | null }[] = [];
    for (;;) {
      const res = await this.#call(`${this.#base}/object/list/${encodeURIComponent(this.buckets[bucket])}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prefix, limit: LIST_PAGE, offset: out.length, sortBy: { column: "name", order: "asc" } }),
      });
      const page = (await res.json()) as { name: string; id: string | null; created_at: string | null }[];
      out.push(...page.map((o) => ({ name: o.name, createdAt: o.id && o.created_at ? new Date(o.created_at) : null })));
      if (page.length < LIST_PAGE) return out;
    }
  }

  /** Delete objects; returns the paths the service reports as removed (missing ones are not an error). */
  async remove(bucket: BucketName, paths: string[]): Promise<string[]> {
    if (paths.length === 0) return [];
    paths.forEach(assertObjectPath);
    const res = await this.#call(`${this.#base}/object/${encodeURIComponent(this.buckets[bucket])}`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prefixes: paths }),
    });
    const j = (await res.json()) as { name: string }[];
    return j.map((o) => o.name);
  }

  /**
   * A signed URL the browser PUTs the file to directly (the roll CSV, plan "Uploads"), so the bytes never pass
   * through a function. The bucket's size and content-type limits still apply at upload.
   */
  async createSignedUploadUrl(bucket: BucketName, path: string, opts: { upsert?: boolean } = {}): Promise<{ url: string; token: string; path: string }> {
    const res = await this.#call(this.#objectUrl("object/upload/sign", bucket, path), {
      method: "POST",
      headers: opts.upsert ? { "x-upsert": "true" } : {},
    });
    const j = (await res.json()) as { url: string; token?: string };
    const url = new URL(`${this.#base}${j.url}`);
    return { url: url.toString(), token: j.token ?? url.searchParams.get("token") ?? "", path };
  }

  /** A time-limited download URL for a private object (signature images for an admin). */
  async createSignedUrl(bucket: BucketName, path: string, expiresInSeconds: number): Promise<string> {
    if (!Number.isInteger(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > 3600) throw new RangeError("expiresIn must be 1..3600 s");
    const res = await this.#call(this.#objectUrl("object/sign", bucket, path), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expiresIn: expiresInSeconds }),
    });
    const j = (await res.json()) as { signedURL?: string; signedUrl?: string };
    const rel = j.signedURL ?? j.signedUrl;
    if (!rel) throw new StorageError(502, "BadResponse", "no signed URL in the response");
    return `${this.#base}${rel.startsWith("/") ? "" : "/"}${rel}`;
  }

  /** Public URL of an object in a public bucket (media, branding). No request is made. */
  publicUrl(bucket: "media" | "branding", path: string): string {
    return this.#objectUrl("object/public", bucket, path);
  }
}

async function toStorageError(res: Response): Promise<StorageError> {
  let body: { statusCode?: string | number; code?: string; error?: string; message?: string } = {};
  try {
    body = (await res.json()) as typeof body;
  } catch {
    /* not JSON */
  }
  const meant = Number(body.statusCode);
  const status = Number.isInteger(meant) && meant >= 400 ? meant : res.status;
  return new StorageError(status, body.code ?? body.error ?? `HTTP${res.status}`, body.message ?? res.statusText);
}

let client: StorageClient | undefined;

/** The storage client for the configured project (or the local stand-in). */
export function storage(): StorageClient {
  client ??= new StorageClient(storageConfigFromEnv());
  return client;
}
