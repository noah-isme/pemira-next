/**
 * Plan step 14 acceptance: "in that one-CPU container twenty concurrent verifications leave an unrelated
 * request under 200 ms at p95". Run in a container limited to one CPU (docs/auth-hashing.md):
 *
 *   docker run --rm --cpus=1 --memory=2g -e UV_THREADPOOL_SIZE=6 -v "$PWD":/app:ro -w /app node:24 \
 *     node --conditions=react-server --import tsx scripts/auth/bench-concurrent-verify.mts
 *
 * The server (this process) uses the real password module (src/server/auth/password.ts: parameters, maxmem,
 * concurrency limit). `/verify` runs one verification; `/unrelated` reads a file through the thread pool and
 * answers JSON, standing for any other request. A child process in the same container (same CPU) keeps
 * twenty verifications in flight and measures `/unrelated` meanwhile. Exit code 1 if p95 >= 200 ms.
 */
import { fork } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import { fileURLToPath } from "node:url";

const CONCURRENT = Number(process.env.CONCURRENT ?? 20);
const SAMPLES = Number(process.env.SAMPLES ?? 300);
const INTERVAL_MS = Number(process.env.INTERVAL_MS ?? 20);
const LIMIT_MS = 200;

type Sample = number[];
const pct = (xs: Sample, q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] * 10) / 10;
};

function get(port: number, path: string): Promise<number> {
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    const r = http.get({ host: "127.0.0.1", port, path, agent: false }, (res) => {
      res.resume();
      res.on("end", () => (res.statusCode === 200 ? resolve(performance.now() - t0) : reject(new Error(`${path}: ${res.statusCode}`))));
    });
    r.on("error", reject);
  });
}

async function client(port: number) {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const measure = async () => {
    const xs: number[] = [];
    for (let i = 0; i < SAMPLES; i++) {
      xs.push(await get(port, "/unrelated"));
      await sleep(INTERVAL_MS);
    }
    return xs;
  };
  const idle = await measure();
  let running = true;
  let verifications = 0;
  const worker = async () => {
    while (running) {
      await get(port, "/verify");
      verifications++;
    }
  };
  const workers = Array.from({ length: CONCURRENT }, worker);
  await sleep(500); // let the verification queue fill
  const t0 = performance.now();
  const loaded = await measure();
  const seconds = (performance.now() - t0) / 1000;
  running = false;
  await Promise.all(workers);
  return { idle, loaded, verifications, seconds };
}

async function server() {
  const { hashPassword, verifyPassword, hashConcurrency, DEFAULT_SCRYPT_PARAMS, scryptComputations } = await import("../../src/server/auth/password");
  const hash = await hashPassword("bench-password");
  const self = fileURLToPath(import.meta.url);
  const srv = http.createServer(async (req, res) => {
    try {
      if (req.url === "/verify") {
        const r = await verifyPassword("wrong-password", hash);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: r.ok }));
      } else if (req.url === "/unrelated") {
        const pkg = JSON.parse(await fs.readFile(new URL("../../package.json", import.meta.url), "utf8")) as { name: string };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: { name: pkg.name, at: new Date().toISOString() } }));
      } else res.writeHead(404).end();
    } catch (e) {
      res.writeHead(500).end(String(e));
    }
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  const child = fork(self, ["--client", String(port)], { execArgv: process.execArgv });
  const result = await new Promise<Awaited<ReturnType<typeof client>>>((resolve, reject) => {
    child.once("message", (m) => resolve(m as Awaited<ReturnType<typeof client>>));
    child.once("error", reject);
  });
  srv.close();
  const out = {
    node: process.version,
    availableParallelism: os.availableParallelism(),
    cpuModel: os.cpus()[0]?.model,
    UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE ?? "(unset: 4)",
    hashConcurrency: hashConcurrency(),
    params: DEFAULT_SCRYPT_PARAMS,
    concurrentVerifications: CONCURRENT,
    unrelatedIdle: { n: result.idle.length, p50: pct(result.idle, 0.5), p95: pct(result.idle, 0.95), max: pct(result.idle, 1) },
    unrelatedUnderLoad: { n: result.loaded.length, p50: pct(result.loaded, 0.5), p95: pct(result.loaded, 0.95), max: pct(result.loaded, 1) },
    verificationsPerSecond: Math.round((result.verifications / result.seconds) * 10) / 10,
    scryptComputations: scryptComputations(),
    limitMs: LIMIT_MS,
  };
  const pass = out.unrelatedUnderLoad.p95 < LIMIT_MS;
  console.log(JSON.stringify({ ...out, pass }, null, 2));
  process.exit(pass ? 0 : 1);
}

if (process.argv[2] === "--client") {
  const r = await client(Number(process.argv[3]));
  process.send!(r, () => process.exit(0));
} else {
  await server();
}
