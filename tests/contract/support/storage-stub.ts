/**
 * In-memory stand-in for the Supabase Storage REST API, for contract runs only.
 *
 *   pnpm exec tsx tests/contract/support/storage-stub.ts [port]   (default 55434)
 *
 * Point both the Go API and Next.js at it with SUPABASE_URL=http://127.0.0.1:<port>.
 * Implements exactly what storage-go v0.8 (Go API) and supabase-js storage use here:
 *   POST|PUT /storage/v1/object/{bucket}/{path}           upload
 *   GET      /storage/v1/object/{bucket}/{path}           authenticated download
 *   GET      /storage/v1/object/public/{bucket}/{path}    public download
 *   DELETE   /storage/v1/object/{bucket}  {prefixes:[]}   remove
 * Nothing is persisted; nothing leaves the machine.
 */
import http from "node:http";

export function createStorageStub() {
  const objects = new Map<string, { type: string; data: Buffer }>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url ?? "/", "http://stub");
      const m = url.pathname.match(/^\/storage\/v1\/object\/(public\/)?(.+)$/);
      const json = (code: number, v: unknown) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(v));
      };
      if (!m) return json(404, { statusCode: "404", error: "not_found", message: "Not found" });
      const key = decodeURIComponent(m[2]);
      if ((req.method === "POST" || req.method === "PUT") && !m[1]) {
        objects.set(key, { type: String(req.headers["content-type"] ?? "application/octet-stream"), data: body });
        return json(200, { Key: key });
      }
      if (req.method === "GET") {
        const o = objects.get(key);
        if (!o) return json(400, { statusCode: "404", error: "not_found", message: "Object not found" });
        res.writeHead(200, { "Content-Type": o.type, "Content-Length": String(o.data.length) });
        return res.end(o.data);
      }
      if (req.method === "DELETE") {
        let prefixes: string[] = [];
        try {
          prefixes = (JSON.parse(body.toString("utf8") || "{}").prefixes ?? []) as string[];
        } catch {
          /* empty */
        }
        const removed = prefixes.filter((p) => objects.delete(`${key}/${p}`)).map((p) => ({ name: p }));
        return json(200, removed);
      }
      return json(405, { statusCode: "405", error: "method_not_allowed", message: req.method });
    });
  });
  return { server, objects };
}

if (process.argv[1] && /storage-stub\.ts$/.test(process.argv[1])) {
  const port = Number(process.argv[2] ?? 55434);
  createStorageStub().server.listen(port, "127.0.0.1", () => {
    process.stdout.write(`storage stub on http://127.0.0.1:${port}\n`);
  });
}
