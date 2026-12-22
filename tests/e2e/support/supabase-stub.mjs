// Supabase Storage stand-in for the e2e stacks and local development.
//
// Usage: node supabase-stub.mjs <port> [--buckets <buckets.json> [--no-buckets]] [--secret <service key>]
//
// Two modes:
// - Legacy (no --buckets): no configuration needed. Any bucket, no limits, no auth.
//     POST|PUT /storage/v1/object/<bucket>/<path>        raw body stored in memory -> {"Key":"<bucket>/<path>"}
//     GET      /storage/v1/object/public/<bucket>/<path> serves the stored bytes (404 if unknown)
//     DELETE   /storage/v1/object/<bucket>                removes (storage-go sends a JSON body of prefixes)
// - Configured (--buckets db/storage/buckets.json): the buckets of the target app, with the same limits as the
//   real buckets are configured with (file size, allowed content types, public or private), and nothing the
//   real service does not enforce. Bucket names come from the env variable named in the file, else its default.
//   Behaviour follows supabase/storage (src/storage/uploader.ts, validators/mime-type.ts, internal/errors):
//     - binary upload: content type = Content-Type header (default application/octet-stream);
//       multipart upload: the `contentType` form field, else the file part's type;
//       parameters (`; charset=...`) are ignored; `type/*` in the allow-list matches any subtype;
//     - a known Content-Length above the limit is refused before the body is read; a body that grows past it
//       is refused too; the limit is min(bucket limit, global limit);
//     - errors are HTTP 400 with {statusCode: "<real status>", code, error, message} (storage's legacy
//       user status code), e.g. statusCode "413" EntityTooLarge, "415" InvalidMimeType, "409" Duplicate;
//     - signed upload URLs: POST /object/upload/sign/<bucket>/<path> (service key) -> {url, token};
//       PUT /object/upload/sign/<bucket>/<path>?token=... (no key) uploads; x-upsert as given at signing;
//     - signed download URLs: POST /object/sign/<bucket>/<path> {expiresIn} -> {signedURL}; GET it;
//     - authenticated read: GET /object/authenticated/<bucket>/<path> or /object/<bucket>/<path> with the key;
//     - listing: POST /object/list/<bucket> {prefix, limit, offset} (service key) -> what is directly under the
//       prefix, by name; a folder has id and created_at null;
//     - public read only for public buckets;
//     - bucket administration (service key): GET /bucket, GET|PUT /bucket/<id>, POST /bucket. With --no-buckets
//       the stand-in starts like a new project, without any (tests of pnpm storage:provision:remote);
//     - CORS: like the real service, any origin may call (the request's Origin is echoed); preflights answered.
// Test hooks (both modes): GET /__uploads (JSON list), POST /__reset, GET /__buckets.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";

const args = process.argv.slice(2);
const port = Number(args.find((a) => /^\d+$/.test(a)) ?? process.env.PORT ?? 18087);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? undefined : args[i + 1];
};
const bucketsFile = flag("buckets");
const serviceKey = flag("secret") ?? process.env.SUPABASE_SECRET_KEY;

/** @typedef {{ role: string, name: string, public: boolean, fileSizeLimit: number, allowedMimeTypes: string[] }} Bucket */
/** @type {Map<string, Bucket> | null} null = legacy mode */
let buckets = null;
let globalLimit = 50 * 1024 * 1024;
if (bucketsFile) {
  const cfg = JSON.parse(fs.readFileSync(bucketsFile, "utf8"));
  globalLimit = cfg.globalFileSizeLimit ?? globalLimit;
  buckets = new Map();
  for (const [role, b] of args.includes("--no-buckets") ? [] : Object.entries(cfg.buckets)) {
    const name = process.env[b.env] || b.default;
    buckets.set(name, { role, name, public: !!b.public, fileSizeLimit: b.fileSizeLimit, allowedMimeTypes: b.allowedMimeTypes ?? [] });
  }
}

/** @type {Map<string, {body: Buffer, contentType: string, at: string}>} */
const objects = new Map();
/** @type {Map<string, {key: string, upsert: boolean, exp: number, scope: "upload" | "download"}>} */
const tokens = new Map();

// ------------------------------------------------------------------ helpers (exported for unit tests)

/** storage's parseMediaType: lower-cased type/subtype without parameters, or undefined if malformed. */
export function parseMediaType(value, allowWildcard = false) {
  const t = String(value ?? "").split(";")[0].trim().toLowerCase();
  const re = allowWildcard ? /^[a-z0-9!#$&^_.+-]+\/([a-z0-9!#$&^_.+-]+|\*)$/ : /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;
  return re.test(t) ? t : undefined;
}

export function mimeAllowed(mime, allowed) {
  if (!allowed || allowed.length === 0) return true;
  const requested = parseMediaType(mime);
  if (!requested) return false;
  const wildcard = requested.slice(0, requested.indexOf("/") + 1) + "*";
  return allowed.some((a) => {
    const p = parseMediaType(a, true);
    return a === requested || a === wildcard || p === requested || p === wildcard;
  });
}

const storageError = (status, code, message) => ({ http: status === 500 ? 500 : 400, body: { statusCode: String(status), code, error: code, message } });
const ERR = {
  tooLarge: () => storageError(413, "EntityTooLarge", "The object exceeded the maximum allowed size"),
  mime: (m) => storageError(415, "InvalidMimeType", `mime type ${m} is not supported`),
  duplicate: () => storageError(409, "Duplicate", "The resource already exists"),
  notFound: () => storageError(404, "NoSuchKey", "Object not found"),
  bucket: () => storageError(404, "NoSuchBucket", "Bucket not found"),
  auth: () => storageError(403, "InvalidJWT", "invalid signature"),
  token: () => storageError(400, "InvalidSignature", "The signature is invalid or has expired"),
};

/** Minimal multipart/form-data parser: returns fields and the first file part. */
export function parseMultipart(body, contentTypeHeader) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentTypeHeader);
  if (!m) return null;
  const boundary = Buffer.from(`--${m[1] ?? m[2]}`);
  const fields = {};
  let file = null;
  let pos = body.indexOf(boundary);
  while (pos !== -1) {
    const start = pos + boundary.length;
    if (body.subarray(start, start + 2).toString() === "--") break;
    const headerEnd = body.indexOf("\r\n\r\n", start);
    if (headerEnd === -1) break;
    const headers = body.subarray(start + 2, headerEnd).toString("utf8");
    const next = body.indexOf(boundary, headerEnd + 4);
    if (next === -1) break;
    const content = body.subarray(headerEnd + 4, next - 2); // strip the CRLF before the boundary
    const name = /name="([^"]*)"/i.exec(headers)?.[1] ?? "";
    const isFile = /filename="/i.test(headers);
    const type = /content-type:\s*([^\r\n]+)/i.exec(headers)?.[1]?.trim();
    if (isFile && !file) file = { name, type: type ?? "application/octet-stream", content };
    else if (!isFile) fields[name] = content.toString("utf8");
    pos = next;
  }
  return { fields, file };
}

// ------------------------------------------------------------------ server

function corsHeaders(req) {
  return {
    "access-control-allow-origin": req.headers.origin ?? "*",
    "access-control-allow-methods": "GET,HEAD,POST,PUT,DELETE,OPTIONS",
    "access-control-allow-headers": req.headers["access-control-request-headers"] ?? "authorization,apikey,content-type,x-upsert,cache-control,x-client-info",
    "access-control-expose-headers": "content-length,content-type,etag",
    "access-control-max-age": "86400",
    vary: "origin",
  };
}

const authorised = (req) => {
  if (!buckets) return true; // legacy mode: the Go API's key is a dummy
  const h = req.headers.authorization ?? "";
  const key = h.startsWith("Bearer ") ? h.slice(7) : (req.headers.apikey ?? "");
  return serviceKey ? key === serviceKey : key.length > 0;
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  const path = decodeURIComponent(url.pathname);
  const cors = corsHeaders(req);
  const send = (status, value, extra = {}) => {
    if (res.headersSent) return;
    res.writeHead(status, { "content-type": "application/json", ...cors, ...extra });
    res.end(JSON.stringify(value));
  };
  const fail = (e) => send(e.http, e.body);
  const serve = (o, head) => {
    res.writeHead(200, { "content-type": o.contentType, "content-length": o.body.length, ...cors });
    res.end(head ? undefined : o.body);
  };

  if (req.method === "OPTIONS") {
    res.writeHead(200, cors);
    return res.end();
  }

  // Uploads are checked against the bucket before the body is read (known Content-Length).
  const uploadSigned = path.match(/^\/storage\/v1\/object\/upload\/sign\/([^/]+)\/(.+)$/);
  const uploadDirect = path.match(/^\/storage\/v1\/object\/(?!public\/|sign\/|upload\/|authenticated\/|list\/)([^/]+)\/(.+)$/);
  /** @type {null | { bucket: string, key: string, upsert: boolean, mode: "signed" | "direct" }} */
  let upload = null;
  if (uploadSigned && req.method === "PUT") {
    const t = tokens.get(url.searchParams.get("token") ?? "");
    const key = `${uploadSigned[1]}/${uploadSigned[2]}`;
    if (!t || t.scope !== "upload" || t.key !== key || t.exp < Date.now()) {
      req.resume();
      return fail(ERR.token());
    }
    upload = { bucket: uploadSigned[1], key, upsert: t.upsert, mode: "signed" };
  } else if (uploadDirect && (req.method === "POST" || req.method === "PUT")) {
    if (!authorised(req)) {
      req.resume();
      return fail(ERR.auth());
    }
    upload = { bucket: uploadDirect[1], key: `${uploadDirect[1]}/${uploadDirect[2]}`, upsert: req.method === "PUT" || req.headers["x-upsert"] === "true", mode: "direct" };
  }
  let limit = Infinity;
  let bucketCfg;
  if (upload && buckets) {
    bucketCfg = buckets.get(upload.bucket);
    if (!bucketCfg) {
      req.resume();
      return fail(ERR.bucket());
    }
    limit = Math.min(bucketCfg.fileSizeLimit ?? globalLimit, globalLimit);
    const ct = req.headers["content-type"] ?? "";
    if (!ct.startsWith("multipart/form-data")) {
      const mime = ct || "application/octet-stream";
      if (!mimeAllowed(mime, bucketCfg.allowedMimeTypes)) {
        req.resume();
        return fail(ERR.mime(mime));
      }
      const len = Number(req.headers["content-length"]);
      if (Number.isFinite(len) && len > limit) {
        req.resume();
        return fail(ERR.tooLarge());
      }
    }
  }

  const chunks = [];
  let size = 0;
  let overflow = false;
  req.on("data", (c) => {
    size += c.length;
    if (size > limit + 64 * 1024) overflow = true; // multipart framing allowance; checked exactly below
    if (!overflow) chunks.push(c);
  });
  req.on("end", () => {
    const body = Buffer.concat(chunks);

    if (path === "/__uploads" && req.method === "GET") {
      return send(200, [...objects.entries()].map(([key, o]) => ({ path: key, bytes: o.body.length, contentType: o.contentType, at: o.at })));
    }
    if (path === "/__reset" && req.method === "POST") {
      objects.clear();
      tokens.clear();
      return send(200, { ok: true });
    }
    if (path === "/__buckets" && req.method === "GET") return send(200, buckets ? [...buckets.values()] : null);

    if (upload) {
      if (overflow) return fail(ERR.tooLarge());
      let content = body;
      let contentType;
      const ct = req.headers["content-type"] ?? "";
      if (ct.startsWith("multipart/form-data")) {
        const mp = parseMultipart(body, ct);
        if (!mp?.file) return send(400, { statusCode: "400", code: "InvalidRequest", error: "InvalidRequest", message: "No file found in the request" });
        content = mp.file.content;
        contentType = mp.fields.contentType || mp.file.type;
        if (bucketCfg && !mimeAllowed(contentType, bucketCfg.allowedMimeTypes)) return fail(ERR.mime(contentType));
      } else if (buckets) {
        contentType = ct || "application/octet-stream";
      } else {
        // Legacy mode: the Go API sends octet-stream for images; sniff PNG/JPEG like before.
        const sniff = body.subarray(0, 4).toString("hex");
        contentType = sniff === "89504e47" ? "image/png" : sniff.startsWith("ffd8") ? "image/jpeg" : (ct || "application/octet-stream");
      }
      if (content.length > limit) return fail(ERR.tooLarge());
      if (buckets && !upload.upsert && objects.has(upload.key)) return fail(ERR.duplicate());
      objects.set(upload.key, { body: content, contentType, at: new Date().toISOString() });
      return send(200, upload.mode === "signed" ? { Key: upload.key, version: crypto.randomUUID() } : { Key: upload.key, Id: upload.key });
    }

    const admin = buckets && path.match(/^\/storage\/v1\/bucket(?:\/([^/]+))?$/);
    if (admin) {
      if (!authorised(req)) return fail(ERR.auth());
      const view = (b) => ({ id: b.name, name: b.name, public: b.public, file_size_limit: b.fileSizeLimit ?? null, allowed_mime_types: b.allowedMimeTypes.length ? b.allowedMimeTypes : null });
      if (req.method === "GET" && !admin[1]) return send(200, [...buckets.values()].map(view));
      const found = admin[1] ? buckets.get(admin[1]) : undefined;
      if (admin[1] && !found) return fail(ERR.bucket());
      if (req.method === "GET") return send(200, view(found));
      const b = JSON.parse(body.toString() || "{}");
      if (b.file_size_limit > globalLimit) return fail(ERR.tooLarge());
      if (req.method === "POST" && !admin[1]) {
        const name = b.id || b.name;
        if (buckets.has(name)) return fail(ERR.duplicate());
        buckets.set(name, { role: name, name, public: b.public ?? false, fileSizeLimit: b.file_size_limit ?? undefined, allowedMimeTypes: b.allowed_mime_types ?? [] });
        return send(200, { name });
      }
      if (req.method === "PUT" && found) {
        if (b.public !== undefined) found.public = b.public;
        if (b.file_size_limit !== undefined) found.fileSizeLimit = b.file_size_limit ?? undefined;
        if (b.allowed_mime_types !== undefined) found.allowedMimeTypes = b.allowed_mime_types ?? [];
        return send(200, { message: "Successfully updated" });
      }
    }

    const sign = path.match(/^\/storage\/v1\/object\/(upload\/)?sign\/([^/]+)\/(.+)$/);
    if (sign && req.method === "POST") {
      if (!authorised(req)) return fail(ERR.auth());
      if (buckets && !buckets.has(sign[2])) return fail(ERR.bucket());
      const key = `${sign[2]}/${sign[3]}`;
      const token = crypto.randomBytes(24).toString("base64url");
      if (sign[1]) {
        tokens.set(token, { key, upsert: req.headers["x-upsert"] === "true", exp: Date.now() + 2 * 3600_000, scope: "upload" });
        return send(200, { url: `/object/upload/sign/${key}?token=${token}`, token });
      }
      if (!objects.has(key)) return fail(ERR.notFound());
      let expiresIn = 60;
      try {
        expiresIn = Number(JSON.parse(body.toString() || "{}").expiresIn ?? 60);
      } catch {
        /* default */
      }
      tokens.set(token, { key, upsert: false, exp: Date.now() + expiresIn * 1000, scope: "download" });
      return send(200, { signedURL: `/object/sign/${key}?token=${token}` });
    }
    if (sign && (req.method === "GET" || req.method === "HEAD") && !sign[1]) {
      const t = tokens.get(url.searchParams.get("token") ?? "");
      const key = `${sign[2]}/${sign[3]}`;
      if (!t || t.scope !== "download" || t.key !== key || t.exp < Date.now()) return fail(ERR.token());
      const o = objects.get(key);
      return o ? serve(o, req.method === "HEAD") : fail(ERR.notFound());
    }

    const pub = path.match(/^\/storage\/v1\/object\/public\/([^/]+)\/(.+)$/);
    if (pub && (req.method === "GET" || req.method === "HEAD")) {
      if (buckets && !buckets.get(pub[1])?.public) return fail(ERR.bucket());
      const o = objects.get(`${pub[1]}/${pub[2]}`);
      if (!o) return buckets ? fail(ERR.notFound()) : send(404, { error: "not_found" });
      return serve(o, req.method === "HEAD");
    }
    const authed = path.match(/^\/storage\/v1\/object\/(?:authenticated\/)?([^/]+)\/(.+)$/);
    if (authed && (req.method === "GET" || req.method === "HEAD")) {
      if (!authorised(req)) return fail(ERR.auth());
      const o = objects.get(`${authed[1]}/${authed[2]}`);
      return o ? serve(o, req.method === "HEAD") : fail(ERR.notFound());
    }
    const list = path.match(/^\/storage\/v1\/object\/list\/([^/]+)$/);
    if (list && req.method === "POST") {
      if (!authorised(req)) return fail(ERR.auth());
      if (buckets && !buckets.has(list[1])) return fail(ERR.bucket());
      const { prefix = "", limit: count = 100, offset = 0 } = JSON.parse(body.toString() || "{}");
      const under = `${list[1]}/${prefix ? `${prefix.replace(/\/+$/, "")}/` : ""}`;
      const entries = new Map();
      for (const [key, o] of objects) {
        if (!key.startsWith(under)) continue;
        const [name, ...deeper] = key.slice(under.length).split("/");
        entries.set(name, deeper.length ? { name, id: null, created_at: null } : { name, id: key, created_at: o.at });
      }
      const sorted = [...entries.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
      return send(200, sorted.slice(offset, offset + count));
    }
    const del = path.match(/^\/storage\/v1\/object\/([^/]+)$/);
    if (del && req.method === "DELETE") {
      if (!authorised(req)) return fail(ERR.auth());
      const removed = [];
      try {
        const prefixes = JSON.parse(body.toString() || "{}").prefixes ?? [];
        for (const p of prefixes) if (objects.delete(`${del[1]}/${p}`)) removed.push({ name: p });
      } catch {
        /* ignore */
      }
      return send(200, removed);
    }
    return send(404, { error: "unhandled", method: req.method, path });
  });
});

if (process.argv[1]?.endsWith("supabase-stub.mjs")) {
  server.listen(port, "127.0.0.1", () =>
    console.log(`supabase-stub listening on ${port}${buckets ? ` (buckets: ${[...buckets.keys()].join(", ")})` : " (legacy mode)"}`),
  );
}
