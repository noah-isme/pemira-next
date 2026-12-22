#!/usr/bin/env node
// pnpm db:dev: the local development database. PGlite on `.pglite/data`, served over TCP by
// @electric-sql/pglite-socket so the app talks to it with an unmodified `pg` client and DATABASE_URL.
//
//   PGLITE_PORT                    TCP port (default 54331), always bound to 127.0.0.1
//   PGLITE_DIR                     state directory (default .pglite/; data in data/, lock in server.lock)
//   PGLITE_IDLE_TX_TIMEOUT_MS      roll back a transaction whose connection sent nothing for this long (default 30000; 0 = off)
//   PGLITE_MAX_CONNECTIONS         concurrent client connections (default 8; they are serialised, see below)
//   --no-migrate                   do not apply pending migrations at start
//
// Behaviour the scripts rely on (recorded in README.md, "PGlite"):
// - One process per data directory: a lock file refuses a second server (or a db:reset) with a clear message;
//   a lock left by a dead process is removed and the data kept.
// - PGlite has one backend. pglite-socket multiplexes connections and serialises them: while one connection is
//   inside a transaction every other connection waits. A transaction left open (a request killed half way, a
//   debugger pause) would therefore block everyone. Two remedies:
//     * the watchdog below rolls back a transaction whose connection has been silent for PGLITE_IDLE_TX_TIMEOUT_MS;
//     * `pnpm db:unstick` asks this process (control port in the lock file) to drop every connection, which
//       rolls back any open transaction. Neither deletes committed data.
//   PostgreSQL's own idle_in_transaction_session_timeout must NOT be used on PGlite: when it fires it terminates
//   the only backend and the PGlite process stops responding (measured on 0.6.3; README.md). If the data
//   directory's configuration sets it (ALTER SYSTEM), the server overrides it to 0 and warns.
// - A connection that closes mid-transaction is rolled back by pglite-socket itself.
// - After a crash (kill -9) the next start recovers committed data from the WAL; uncommitted work is lost.
import { randomBytes } from "node:crypto";
import http from "node:http";
import { DEFAULT_PGLITE_PORT, migrationsDir, parseArgs, pgliteAdapter, pgliteDataDir, pgliteLockFile, pgliteUrl, rolesFile } from "./lib/db.mjs";
import { acquireLock } from "./lib/lock.mjs";
import { migrate } from "./lib/migrate.mjs";

const log = (m) => console.log(`[pglite] ${m}`);
const { opts } = parseArgs(process.argv.slice(2));
const port = Number(process.env.PGLITE_PORT ?? DEFAULT_PGLITE_PORT);
const idleTxMs = Number(process.env.PGLITE_IDLE_TX_TIMEOUT_MS ?? 30_000);
const maxConnections = Number(process.env.PGLITE_MAX_CONNECTIONS ?? 8);
const dataDir = pgliteDataDir();
const lockFile = pgliteLockFile();

let lock;
try {
  lock = acquireLock(lockFile, { kind: "server", dataDir, port }, log);
} catch (e) {
  console.error(`[pglite] ${e instanceof Error ? e.message : String(e)}`);
  process.exit(3);
}

const { PGlite } = await import("@electric-sql/pglite");
const { PGLiteSocketServer } = await import("@electric-sql/pglite-socket");

let db;
let server;
let control;
let watchdog;
let stopping = false;

async function shutdown(code) {
  if (stopping) return;
  stopping = true;
  clearInterval(watchdog);
  try {
    await server?.stop();
  } catch {
    /* ignore */
  }
  control?.close();
  try {
    await db?.close();
  } catch {
    /* ignore */
  }
  lock.release();
  log("stopped");
  process.exit(code);
}
process.on("SIGINT", () => void shutdown(0));
process.on("SIGTERM", () => void shutdown(0));
process.on("SIGHUP", () => void shutdown(0));

try {
  const t0 = Date.now();
  db = await PGlite.create({ dataDir });
  const [{ v, idle }] = (await db.query("SELECT current_setting('server_version') AS v, current_setting('idle_in_transaction_session_timeout') AS idle")).rows;
  if (idle !== "0") {
    // Only ALTER SYSTEM persists it on PGlite (ALTER DATABASE/ROLE settings are not applied by PGlite).
    // There is one backend shared by every connection, so a session-level SET covers all of them.
    await db.exec("SET idle_in_transaction_session_timeout = 0");
    log(
      `WARNING: idle_in_transaction_session_timeout was ${idle} (from ALTER SYSTEM in ${dataDir}); on PGlite it kills the only backend ` +
        "and hangs the process, so it is overridden to 0 here. Remove it with ALTER SYSTEM RESET idle_in_transaction_session_timeout.",
    );
  }
  log(`PostgreSQL ${v} (PGlite), data ${dataDir}, opened in ${Date.now() - t0} ms`);
  if (!opts["no-migrate"]) {
    const r = await migrate(pgliteAdapter(db, false), { migrationsDir, rolesFile, applyLocalRoles: true, log: (m) => log(m) });
    log(`migrations: ${r.applied.length} applied now, ${r.alreadyApplied.length} already applied`);
  }

  server = new PGLiteSocketServer({ db, port, host: "127.0.0.1", maxConnections });
  try {
    await server.start();
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === "EADDRINUSE") {
      throw new Error(`port ${port} on 127.0.0.1 is already in use by another program; set PGLITE_PORT to a free port`);
    }
    throw e;
  }

  // ---- control channel for `pnpm db:unstick` (127.0.0.1, random port, token in the 0600 lock file)
  const token = randomBytes(24).toString("hex");
  control = http.createServer(async (req, res) => {
    if (req.headers["x-pemira-token"] !== token) {
      res.writeHead(403).end();
      return;
    }
    if (req.method === "GET" && req.url === "/status") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...server.getStats(), inTransaction: db.isInTransaction() }));
      return;
    }
    if (req.method === "POST" && req.url === "/unstick") {
      const before = { ...server.getStats(), inTransaction: db.isInTransaction() };
      const dropped = await dropAllConnections("db:unstick");
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ before, dropped, inTransaction: db.isInTransaction() }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => control.listen(0, "127.0.0.1", resolve));
  const controlPort = /** @type {import("node:net").AddressInfo} */ (control.address()).port;
  lock.update({ port, controlPort, token });

  // ---- idle-in-transaction watchdog (relies on pglite-socket 0.3.4 internals; pinned in package.json)
  if (idleTxMs > 0) {
    watchdog = setInterval(() => {
      if (!db.isInTransaction() || internals().queue?.processing) return; // a running statement is not idle
      const owner = internals().queue?.lastHandlerId;
      const handler = internals().handlers.find((h) => h.handlerId === owner);
      if (!handler) return;
      const silentFor = Date.now() - (handler.lastActivityTime ?? Date.now());
      if (silentFor > idleTxMs) {
        log(`connection #${owner} has held a transaction open for ${silentFor} ms without sending anything; dropping it (rollback)`);
        void detachHandler(handler);
      }
    }, 1000);
    watchdog.unref();
  }

  const url = pgliteUrl(port);
  log(`ready on ${url.replace("postgres:postgres@", "postgres@")} (max ${maxConnections} connections, idle transaction timeout ${idleTxMs || "off"} ms)`);
  process.send?.({ type: "ready", url, port });
} catch (e) {
  console.error(`[pglite] ${e instanceof Error ? e.message : String(e)}`);
  await shutdown(1);
}

function internals() {
  // pglite-socket keeps these private; the names are checked by tests/integration/dbtools/pglite-server.test.ts.
  const s = /** @type {any} */ (server);
  return { handlers: [...(s.handlers ?? [])], queue: s.queryQueue };
}

/** detach(true) removes the socket listeners first, so the server never hears "close": forget the handler here. */
async function detachHandler(h) {
  await h.detach(true);
  /** @type {any} */ (server).handlers?.delete(h);
}

async function dropAllConnections(reason) {
  const hs = internals().handlers;
  for (const h of hs) await detachHandler(h);
  // A transaction whose connection is already gone: roll it back too.
  if (db.isInTransaction()) {
    await db.exec("ROLLBACK").catch(() => {});
    if (internals().queue) internals().queue.lastHandlerId = null;
  }
  log(`${reason}: dropped ${hs.length} connection(s); committed data is untouched`);
  return hs.length;
}
