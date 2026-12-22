// @vitest-environment node
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Budget, CEILINGS, CeilingError } from "./budget";
import { Browser, Wire } from "./http";
import { Metrics } from "./metrics";

let dir: string;
const file = () => path.join(dir, "budget.json");
const stored = () => JSON.parse(fs.readFileSync(file(), "utf8")) as Record<string, number>;
const start = (used: Partial<Record<keyof typeof CEILINGS, number>>) => fs.writeFileSync(file(), JSON.stringify({ requests: 0, hashes: 0, bytes: 0, ...used }));
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "rehearsal-budget-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("ceilings", () => {
  it("are 20,000 requests, 2,000 password hashes and 250 MB", () => {
    expect(CEILINGS).toEqual({ requests: 20_000, hashes: 2_000, bytes: 250_000_000 });
  });

  it("allow exactly the last unit and refuse the next, for each kind", () => {
    for (const kind of ["requests", "hashes", "bytes"] as const) {
      start({ [kind]: CEILINGS[kind] - 1 });
      const b = new Budget(file());
      b.take(kind);
      expect(b.left(kind)).toBe(0);
      expect(() => b.take(kind)).toThrow(CeilingError);
      expect(b.used[kind]).toBe(CEILINGS[kind]);
    }
  });

  it("count over all runs, and never too little after a kill", () => {
    const first = new Budget(file());
    for (let i = 0; i < 120; i++) first.take("requests"); // no close(): the process was killed
    expect(stored().requests).toBeGreaterThanOrEqual(120);
    const second = new Budget(file());
    expect(second.used.requests).toBeGreaterThanOrEqual(120);
    second.take("requests");
    second.close();
    expect(stored().requests).toBe(second.used.requests);
  });

  it("refuse a damaged counter instead of starting from zero", () => {
    start({ requests: -5 });
    expect(() => new Budget(file())).toThrow(/damaged/);
  });
});

describe("the wire", () => {
  async function withServer(answer: http.RequestListener, fn: (origin: string) => Promise<void>) {
    const server = http.createServer(answer);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  }
  const wire = (origin: string, b: Budget) => new Wire(origin, null, b, new Metrics(path.join(dir, "metrics.jsonl")));

  it("sends nothing once the requests or the hashes are used up", async () => {
    let seen = 0;
    await withServer((_q, r) => (seen++, r.end("{}")), async (origin) => {
      start({ requests: CEILINGS.requests });
      await expect(new Browser(wire(origin, new Budget(file())), "t").get("/x")).rejects.toThrow(/ceiling reached/);
      start({ hashes: CEILINGS.hashes });
      await expect(new Browser(wire(origin, new Budget(file())), "t").request("POST", "/api/v1/auth/login", { json: {}, hash: true })).rejects.toThrow(/ceiling reached/);
    });
    expect(seen).toBe(0);
  });

  it("drops an answer that goes over the bytes, and does not ask again", async () => {
    let seen = 0;
    await withServer((_q, r) => (seen++, r.end(Buffer.alloc(3_000_000))), async (origin) => {
      start({ bytes: CEILINGS.bytes - 1_000_000 });
      const b = new Budget(file());
      await expect(new Browser(wire(origin, b), "t").get("/x")).rejects.toThrow(/ceiling reached/);
      expect(b.used.bytes).toBeLessThanOrEqual(CEILINGS.bytes);
    });
    expect(seen).toBe(1);
  });

  it("does not count a hash for a refused sign-in, and waits for Retry-After", async () => {
    let seen = 0;
    await withServer((_q, r) => {
      if (seen++ === 0) return void r.writeHead(429, { "retry-after": "1" }).end("{}");
      r.end("{}");
    }, async (origin) => {
      const b = new Budget(file());
      const from = performance.now();
      const reply = await new Browser(wire(origin, b), "t").request("POST", "/api/v1/auth/login", { json: {}, hash: true, patienceMs: 10_000 });
      expect(reply.status).toBe(200);
      expect(performance.now() - from).toBeGreaterThanOrEqual(1000);
      expect(b.used).toMatchObject({ hashes: 1, requests: 2 });
    });
  });

  it("renews a sign-in that is too old when a page asks for it, as a browser does, and only once", async () => {
    const asked: string[] = [];
    let renews = true;
    await withServer((q, r) => {
      asked.push(`${q.method} ${q.url}`);
      if (q.url === "/api/v1/auth/refresh") return void r.writeHead(200, renews ? { "set-cookie": "a=new; Path=/" } : {}).end("{}");
      if (q.headers.cookie?.includes("a=new")) return void r.end("page");
      r.writeHead(303, { location: "/api/v1/auth/refresh?next=%2Fvoting" }).end();
    }, async (origin) => {
      const b = () => new Browser(wire(origin, new Budget(file())), "t", { a: "old" });
      expect((await b().page("/voting")).status).toBe(200);
      expect(asked).toEqual(["GET /voting", "POST /api/v1/auth/refresh", "GET /voting"]);
      renews = false;
      expect((await b().page("/voting")).status).toBe(303);
      expect(asked).toHaveLength(6);
    });
  });

  it("does not count the wait for a free connection of its own as time without an answer", async () => {
    await withServer((_q, r) => void setTimeout(() => r.end("{}"), 300), async (origin) => {
      const one = new Wire(origin, null, new Budget(file()), new Metrics(path.join(dir, "metrics.jsonl")), 1);
      const replies = await Promise.all([1, 2, 3].map(() => new Browser(one, "t").request("POST", "/x", { timeoutMs: 500 })));
      expect(replies.map((r) => r.status)).toEqual([200, 200, 200]);
      expect(Math.max(...replies.map((r) => r.ms))).toBeLessThan(500);
      one.close();
    });
  });
});
