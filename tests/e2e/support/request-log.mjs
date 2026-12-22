/**
 * Request log of the e2e server: `next start` keeps none. Loaded into the server process with NODE_OPTIONS=--import
 * (stack-next.ts); writes one JSON line per request Node's HTTP server receives: method, URL and Referer, as sent,
 * and the size of the body as announced (`length`; `chunked` when it is not).
 */
import diagnostics from "node:diagnostics_channel";
import fs from "node:fs";

const file = process.env.E2E_REQUEST_LOG;
if (file) {
  diagnostics.subscribe("http.server.request.start", ({ request }) => {
    fs.appendFileSync(file, `${JSON.stringify({ method: request.method, url: request.url, referer: request.headers.referer ?? null, length: Number(request.headers["content-length"] ?? 0), chunked: "transfer-encoding" in request.headers })}\n`);
  });
}
