/**
 * The PGlite dev database server (scripts/db/pglite-server.mjs) and `pnpm db:unstick`, each test with its own
 * PGLITE_DIR and port. Engine-independent: runs in both legs of the matrix.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { afterEach, describe, expect, test } from "vitest";
import { projectRoot } from "../../../scripts/db/lib/db.mjs";

const procs: ChildProcess[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const p of procs.splice(0)) if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
  await new Promise((r) => setTimeout(r, 200));
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

async function env(extra: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pemira-pgsrv-"));
  dirs.push(dir);
  return { ...process.env, DATABASE_URL: "", PGHOST: "", PGLITE_DIR: dir, PGLITE_PORT: String(await freePort()), ...extra } as NodeJS.ProcessEnv;
}

function start(e: NodeJS.ProcessEnv, args: string[] = []) {
  const p = spawn(process.execPath, ["scripts/db/pglite-server.mjs", ...args], { cwd: projectRoot, env: e, stdio: ["ignore", "pipe", "pipe"] });
  procs.push(p);
  let out = "";
  p.stdout!.on("data", (c) => (out += c));
  p.stderr!.on("data", (c) => (out += c));
  const ready = new Promise<void>((resolve, reject) => {
    const t = setInterval(() => {
      if (out.includes("] ready on")) {
        clearInterval(t);
        resolve();
      }
    }, 50);
    p.on("exit", (code) => {
      clearInterval(t);
      reject(new Error(`server exited ${code}: ${out}`));
    });
  });
  ready.catch(() => {});
  return { p, ready, output: () => out };
}

const url = (e: NodeJS.ProcessEnv) => `postgres://postgres:postgres@127.0.0.1:${e.PGLITE_PORT}/postgres?sslmode=disable`;
async function client(e: NodeJS.ProcessEnv) {
  const c = new pg.Client({ connectionString: url(e) });
  c.on("error", () => {});
  await c.connect();
  return c;
}
const exited = (p: ChildProcess) =>
  new Promise<number | null>((r) => (p.exitCode !== null || p.signalCode !== null ? r(p.exitCode) : p.once("exit", (code) => r(code))));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("PGlite dev server", () => {
  test("applies the migrations at start and reports PostgreSQL 19 (PGlite)", async () => {
    const e = await env();
    const s = start(e);
    await s.ready;
    expect(s.output()).toMatch(/PostgreSQL 19\.\d+ \(PGlite\)/);
    const c = await client(e);
    const rows = (await c.query("SELECT filename FROM public.pemira_schema_migrations")).rows;
    expect(rows.map((r) => r.filename)).toContain("0001_init.sql");
    await c.end();
  });

  test("starting the dev database twice fails with a clear message", async () => {
    const e = await env();
    await start(e, ["--no-migrate"]).ready;
    const second = spawnSync(process.execPath, ["scripts/db/pglite-server.mjs"], { cwd: projectRoot, env: e, encoding: "utf8", timeout: 30_000 });
    expect(second.status).toBe(3);
    expect(second.stdout + second.stderr).toMatch(/already in use by the PGlite dev database server .* Only one process may open it/);
  });

  test("db:reset is refused while the server runs", async () => {
    const e = await env();
    await start(e, ["--no-migrate"]).ready;
    const r = spawnSync(process.execPath, ["scripts/db/reset.mjs"], { cwd: projectRoot, env: e, encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/the PGlite dev server is running/);
  });

  test("killed mid-transaction (kill -9): the restart removes the stale lock and keeps committed data", async () => {
    const e = await env();
    const s = start(e, ["--no-migrate"]);
    await s.ready;
    const c = await client(e);
    await c.query("CREATE TABLE crash_probe (x int)");
    await c.query("INSERT INTO crash_probe VALUES (1)");
    await c.query("BEGIN");
    await c.query("INSERT INTO crash_probe VALUES (2)");
    s.p.kill("SIGKILL");
    await exited(s.p);
    expect(fs.existsSync(path.join(e.PGLITE_DIR!, "server.lock"))).toBe(true);
    const again = start(e, ["--no-migrate"]);
    await again.ready;
    expect(again.output()).toMatch(/removing stale lock .* the data directory is kept/);
    const c2 = await client(e);
    expect((await c2.query("SELECT array_agg(x ORDER BY x) AS xs FROM crash_probe")).rows[0].xs).toEqual([1]);
    await c2.end();
  });

  test("db:unstick removes a stale lock without touching data", async () => {
    const e = await env();
    const s = start(e, ["--no-migrate"]);
    await s.ready;
    s.p.kill("SIGKILL");
    await exited(s.p);
    const r = spawnSync(process.execPath, ["scripts/db/unstick.mjs"], { cwd: projectRoot, env: e, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/removed the stale lock .* Data in .* is kept/);
    expect(fs.existsSync(path.join(e.PGLITE_DIR!, "data"))).toBe(true);
  });

  test("a transaction left open blocks other connections until db:unstick rolls it back", async () => {
    const e = await env({ PGLITE_IDLE_TX_TIMEOUT_MS: "0" });
    const s = start(e, ["--no-migrate"]);
    await s.ready;
    const holder = await client(e);
    await holder.query("CREATE TABLE stuck_probe (x int)");
    await holder.query("INSERT INTO stuck_probe VALUES (1)");
    await holder.query("BEGIN");
    await holder.query("INSERT INTO stuck_probe VALUES (2)");
    // A second client cannot even finish connecting while the transaction is open (pglite-socket serialises).
    const waiter = new pg.Client({ connectionString: url(e) });
    waiter.on("error", () => {});
    let done = false;
    const connected = waiter.connect().then(() => (done = true));
    await sleep(1500);
    expect(done).toBe(false);
    const r = spawnSync(process.execPath, ["scripts/db/unstick.mjs"], { cwd: projectRoot, env: e, encoding: "utf8" });
    expect(r.stdout).toMatch(/dropped \d+ connection\(s\), rolling back the open transaction/);
    await connected.catch(() => {}); // db:unstick drops every connection, the waiting one included
    const after = await client(e);
    expect((await after.query("SELECT array_agg(x) AS xs FROM stuck_probe")).rows[0].xs).toEqual([1]);
    await after.end();
  });

  test("the watchdog rolls back a transaction whose connection stays silent", async () => {
    const e = await env({ PGLITE_IDLE_TX_TIMEOUT_MS: "1500" });
    const s = start(e, ["--no-migrate"]);
    await s.ready;
    const holder = await client(e);
    await holder.query("CREATE TABLE idle_probe (x int)");
    await holder.query("BEGIN");
    await holder.query("INSERT INTO idle_probe VALUES (1)");
    const other = await client(e); // waits until the watchdog drops the holder
    expect((await other.query("SELECT count(*)::int AS n FROM idle_probe")).rows[0].n).toBe(0);
    expect(s.output()).toMatch(/held a transaction open for \d+ ms without sending anything; dropping it \(rollback\)/);
    await other.end();
  });

  test("overrides idle_in_transaction_session_timeout set by ALTER SYSTEM, with a warning", async () => {
    const e = await env();
    const first = start(e, ["--no-migrate"]);
    await first.ready;
    const c = await client(e);
    await c.query("ALTER SYSTEM SET idle_in_transaction_session_timeout = '5s'");
    await c.end();
    first.p.kill("SIGTERM");
    await exited(first.p);
    const second = start(e, ["--no-migrate"]);
    await second.ready;
    expect(second.output()).toMatch(/WARNING: idle_in_transaction_session_timeout was 5s .* overridden to 0/);
    const c2 = await client(e);
    expect((await c2.query("SHOW idle_in_transaction_session_timeout")).rows[0].idle_in_transaction_session_timeout).toBe("0");
    await c2.end();
  });
});

describe("PGlite and idle_in_transaction_session_timeout (recorded behaviour, PGlite 0.6.3)", () => {
  test("when the timeout fires, the PGlite process stops responding (so the dev server never uses it)", () => {
    const script = `
      const { PGlite } = await import("@electric-sql/pglite");
      const db = await PGlite.create();
      await db.exec("SET idle_in_transaction_session_timeout = '300ms'; BEGIN; SELECT 1;");
      await new Promise((r) => setTimeout(r, 1000));
      console.log("querying");
      await db.query("SELECT 1");
      console.log("answered");
      process.exit(0);`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: projectRoot, encoding: "utf8", timeout: 10_000 });
    expect(r.stdout).toContain("querying");
    expect(r.stdout).not.toContain("answered");
    expect(r.signal).toBe("SIGTERM"); // killed by the spawnSync timeout: the process hung
  });
});
