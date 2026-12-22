import http from "node:http";
import https from "node:https";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { ACCOUNT_HEADER } from "../../../src/config/access";
import { accountOfCookies, parseSetCookies } from "../../../tests/contract/lib/transport";
import type { Budget } from "./budget";
import { routeOf, type Metrics, type Sample } from "./metrics";

/** The answer did not come. A write may have been carried out all the same. */
export class NoAnswerError extends Error {}
/** An answer other than the expected one. Never carries the request, which may hold a code or a password. */
export class UnexpectedAnswerError extends Error {
  constructor(what: string, readonly reply: Reply) {
    super(`${what}: got ${reply.status}${reply.code ? ` ${reply.code}` : ""}`);
    this.name = "UnexpectedAnswerError";
  }
}

export type Reply = {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  /** `code` of the app's error envelope, else "". */
  code: string;
  ms: number;
  json: <T = Record<string, unknown>>() => T;
  /** The `data` of the app's envelope. */
  data: <T = Record<string, unknown>>() => T;
};
type Send = { method: string; url: URL; headers: Record<string, string>; body?: Buffer; timeoutMs: number; stage: string; kind: Sample["kind"] };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));
/** Bytes of a header block in HTTP/1.1; a browser on HTTP/2 sends and gets a little less. */
const headerBytes = (first: string, raw: readonly string[]) => first.length + 4 + raw.reduce((n, x) => n + Buffer.byteLength(x) + 2, 0);

/** Sends requests and counts them. Everything the rehearsal sends to the deployment or to Storage's signed URLs goes through here. */
export class Wire {
  private readonly agents: { http: http.Agent; https: https.Agent };
  constructor(readonly origin: string, private readonly bypass: string | null, readonly budget: Budget, readonly metrics: Metrics, sockets = 250) {
    this.agents = { http: new http.Agent({ keepAlive: true, maxSockets: sockets }), https: new https.Agent({ keepAlive: true, maxSockets: sockets }) };
  }

  async send(s: Send): Promise<Reply> {
    this.budget.take("requests");
    const own = s.url.origin === this.origin;
    const headers: Record<string, string> = {
      accept: "*/*",
      "accept-encoding": "gzip, br",
      "accept-language": "id-ID,id;q=0.9",
      "user-agent": "Mozilla/5.0 (Linux; Android 14) pemira-rehearsal",
      ...(own && this.bypass ? { "x-vercel-protection-bypass": this.bypass } : {}),
      ...s.headers,
      ...(s.body ? { "content-length": String(s.body.length) } : {}),
    };
    const path = s.url.pathname + s.url.search;
    const out = headerBytes(`${s.method} ${path} HTTP/1.1`, Object.entries({ host: s.url.host, ...headers }).flat()) + (s.body?.length ?? 0);
    this.budget.take("bytes", out);
    let started = performance.now();
    const { status, res, raw } = await new Promise<{ status: number; res: http.IncomingMessage; raw: Buffer }>((resolve, reject) => {
      const tls = s.url.protocol === "https:";
      const req = (tls ? https : http).request(s.url, { method: s.method, headers, agent: tls ? this.agents.https : this.agents.http }, (r) => {
        const parts: Buffer[] = [];
        const count = (n: number) => {
          try {
            this.budget.take("bytes", n);
          } catch (e) {
            r.destroy(e as Error);
          }
        };
        count(headerBytes(`HTTP/1.1 ${r.statusCode} ${r.statusMessage}`, r.rawHeaders));
        r.on("data", (d: Buffer) => {
          parts.push(d);
          count(d.length);
        });
        r.on("end", () => resolve({ status: r.statusCode ?? 0, res: r, raw: Buffer.concat(parts) }));
        r.on("error", reject);
      });
      let timer: NodeJS.Timeout | undefined;
      // From here on, not before: a request may first wait for a free connection of this machine.
      req.on("socket", () => {
        started = performance.now();
        timer = setTimeout(() => req.destroy(new Error(`no answer within ${s.timeoutMs} ms`)), s.timeoutMs);
      });
      req.on("close", () => clearTimeout(timer));
      req.on("error", reject);
      req.end(s.body);
    }).catch((e: Error) => {
      if (e.name === "CeilingError") throw e;
      throw new NoAnswerError(`${routeOf(s.method, path)}: ${e.message || (e as NodeJS.ErrnoException).code}`);
    });
    const ms = performance.now() - started;
    const encoding = res.headers["content-encoding"];
    const body = raw.length === 0 ? raw : encoding === "br" ? brotliDecompressSync(raw) : encoding === "gzip" ? gunzipSync(raw) : raw;
    this.metrics.add({
      stage: s.stage, route: own ? routeOf(s.method, path) : `${s.method} (storage)`, status, ms: Math.round(ms * 10) / 10, out,
      in: headerBytes(`HTTP/1.1 ${status} ${res.statusMessage}`, res.rawHeaders) + raw.length,
      cache: (res.headers["x-vercel-cache"] as string | undefined) ?? null, proxied: res.headers["x-pemira-proxy"] !== undefined, kind: s.kind,
    });
    const json = <T>() => JSON.parse(body.toString("utf8")) as T;
    let code = "";
    if (status >= 400 && String(res.headers["content-type"]).includes("json")) {
      try {
        code = String(json<{ code?: string }>().code ?? "");
      } catch {
        /* not the app's envelope */
      }
    }
    return { status, headers: res.headers, body, code, ms, json, data: <T>() => json<{ data: T }>().data };
  }

  close(): void {
    this.agents.http.destroy();
    this.agents.https.destroy();
    this.metrics.flush();
    this.budget.close();
  }
}

export type Options = {
  json?: unknown;
  body?: Buffer;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** The server computes a password hash when it accepts this request. */
  hash?: boolean;
  /** Safe to send again when no answer came. GETs always are. */
  repeatable?: boolean;
  /** How long to go on after 429 and 503 answers, each time waiting for Retry-After. */
  patienceMs?: number;
  /** Sends the write without one of the headers a browser sends. */
  without?: ("origin" | "account" | "cookie")[];
};

/** Milliseconds to wait before asking again, or null when the answer does not ask for that. */
export function retryAfterMs(reply: Pick<Reply, "status" | "headers">): number | null {
  if (reply.status !== 429 && reply.status !== 503) return null;
  const seconds = Number(reply.headers["retry-after"]);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.max(1, seconds) * 1000 : null;
}

/** One browser: its cookies, and what the app's own client does (src/utils/apiClient.ts): origin, account header, refresh. */
export class Browser {
  private jar = new Map<string, string>();
  private refreshing: Promise<boolean> | null = null;
  constructor(
    private readonly wire: Wire,
    public stage: string,
    saved?: Record<string, string>,
    private readonly onCookies?: (jar: Record<string, string>) => void,
    /** Signs in again when the session cannot be refreshed any more. */
    private readonly again?: () => Promise<boolean>,
  ) {
    if (saved) this.jar = new Map(Object.entries(saved));
  }
  get signedIn(): boolean {
    return this.jar.size > 0;
  }
  get cookies(): Record<string, string> {
    return Object.fromEntries(this.jar);
  }
  get account(): string | null {
    return accountOfCookies(this.cookieHeader());
  }
  private cookieHeader = () => [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");

  private async once(method: string, path: string, o: Options): Promise<Reply> {
    const url = new URL(path, this.wire.origin);
    const out = new Set(o.without ?? []);
    const headers: Record<string, string> = {};
    if (this.jar.size > 0 && !out.has("cookie")) headers.cookie = this.cookieHeader();
    if (method !== "GET" && !out.has("origin")) headers.origin = this.wire.origin;
    const auth = /^\/api\/v1\/auth\/(?:me|login|refresh|logout)$/.test(url.pathname);
    if (url.pathname.startsWith("/api/") && !auth && !out.has("account") && !out.has("cookie") && this.account) headers[ACCOUNT_HEADER.toLowerCase()] = this.account;
    let body = o.body;
    if (o.json !== undefined) {
      body = Buffer.from(JSON.stringify(o.json));
      headers["content-type"] = "application/json";
    }
    Object.assign(headers, o.headers);
    if (o.hash) this.wire.budget.take("hashes");
    const reply = await this.wire.send({
      method, url, headers, body, timeoutMs: o.timeoutMs ?? 30_000, stage: this.stage, kind: /^\/(?!api\/).*\.[a-z0-9]{2,5}$/.test(url.pathname) ? "static" : "app",
    });
    if (o.hash && (reply.status === 429 || reply.status === 503)) this.wire.budget.giveBackHash();
    const set = reply.headers["set-cookie"];
    if (set && !out.has("cookie")) {
      const fresh = parseSetCookies(set);
      for (const line of set) {
        const name = line.slice(0, line.indexOf("="));
        if (fresh.has(name)) this.jar.set(name, fresh.get(name)!);
        else this.jar.delete(name);
      }
      this.onCookies?.(this.cookies);
    }
    return reply;
  }

  /** One refresh for all requests that found the access token too old. */
  private refresh(): Promise<boolean> {
    this.refreshing ??= (async () => {
      if ((await this.once("POST", "/api/v1/auth/refresh", {})).status === 200) return true;
      return this.again ? this.again() : false;
    })().finally(() => (this.refreshing = null));
    return this.refreshing;
  }

  async request(method: string, path: string, o: Options = {}): Promise<Reply> {
    const giveUp = performance.now() + (o.patienceMs ?? 0);
    let lost = 0;
    let refreshed = false;
    for (;;) {
      let reply: Reply;
      try {
        reply = await this.once(method, path, o);
      } catch (e) {
        if (!(e instanceof NoAnswerError) || !(method === "GET" || o.repeatable) || ++lost > 3) throw e;
        await sleep(2 ** lost * 1000);
        continue;
      }
      // An API call answers 401 when the access token is too old; a page redirects to the refresh route (src/proxy.ts).
      const tooOld = reply.status === 401 || (reply.status === 303 && String(reply.headers.location ?? "").includes("/api/v1/auth/refresh?"));
      if (tooOld && !refreshed && this.jar.size > 0 && !o.without && !o.hash) {
        refreshed = true;
        if (await this.refresh()) continue;
      }
      const wait = retryAfterMs(reply);
      if (wait === null || performance.now() + wait > giveUp) return reply;
      await sleep(wait + Math.random() * 1000);
    }
  }

  get = (path: string, o?: Options) => this.request("GET", `/api/v1${path}`, o);
  post = (path: string, json?: unknown, o?: Options) => this.request("POST", `/api/v1${path}`, { ...(json === undefined ? {} : { json }), ...o });
  put = (path: string, json: unknown, o?: Options) => this.request("PUT", `/api/v1${path}`, { json, repeatable: true, ...o });
  patch = (path: string, json: unknown, o?: Options) => this.request("PATCH", `/api/v1${path}`, { json, repeatable: true, ...o });
  page = (path: string, o?: Options) => this.request("GET", path, { headers: { accept: "text/html" }, ...o });

  async upload(path: string, file: { name: string; type: string; data: Buffer }): Promise<Reply> {
    const boundary = "----rehearsal7f3a91c2";
    const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`;
    const body = Buffer.concat([Buffer.from(head), file.data, Buffer.from(`\r\n--${boundary}--\r\n`)]);
    return this.request("POST", `/api/v1${path}`, { body, headers: { "content-type": `multipart/form-data; boundary=${boundary}` }, timeoutMs: 60_000 });
  }

  /** A signed upload straight to Storage: no cookie, no account, no bypass secret. */
  signedPut(url: string, type: string, body: Buffer): Promise<Reply> {
    return this.wire.send({ method: "PUT", url: new URL(url), headers: { origin: this.wire.origin, "content-type": type }, body, timeoutMs: 60_000, stage: this.stage, kind: "storage" });
  }
}

let reads = 0;
/** The path with a query nobody has used yet: the query is part of the CDN's cache key. */
export const uncached = (path: string) => `${path}${path.includes("?") ? "&" : "?"}_r=${Date.now().toString(36)}-${++reads}`;

/** The reply, if it has one of the statuses (and the code, when one is named). */
export function expectReply(what: string, reply: Reply, status: number | number[], code?: string): Reply {
  if (![status].flat().includes(reply.status) || (code !== undefined && reply.code !== code)) throw new UnexpectedAnswerError(`${what}: expected ${[status].flat().join(" or ")}${code ? ` ${code}` : ""}`, reply);
  return reply;
}

/** Runs `work` for every item, at most `limit` at a time. The first error stops the start of further items and is thrown at the end. */
export async function pool<T>(items: readonly T[], limit: number, work: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  let failure: { error: unknown } | null = null;
  const worker = async () => {
    while (next < items.length && !failure) {
      const i = next++;
      try {
        await work(items[i], i);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw (failure as { error: unknown }).error;
}

/** Spaces out requests: at most `perMinute` in any minute, evenly. */
export class Pacer {
  private next = 0;
  constructor(private readonly perMinute: number) {}
  async turn(): Promise<void> {
    const at = Math.max(performance.now(), this.next);
    this.next = at + 60_000 / this.perMinute;
    await sleep(at - performance.now());
  }
}
export { sleep };
