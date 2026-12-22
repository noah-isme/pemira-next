#!/usr/bin/env node
// pnpm db:unstick [--force]
//
// Frees the local PGlite dev database without deleting data:
// - server running and responsive: drops every client connection, which rolls back any open transaction
//   (the app's pool reconnects on its next query);
// - lock left by a dead process: removes the stale lock (the next start recovers committed data from the WAL);
// - server running but not responding within 5 s: says so; with --force it stops the process (SIGTERM, then
//   SIGKILL) and removes the lock. Committed data survives a kill; uncommitted work is lost.
import fs from "node:fs";
import { parseArgs, pgliteLockFile } from "./lib/db.mjs";
import { pidAlive, readLock } from "./lib/lock.mjs";

const { opts } = parseArgs(process.argv.slice(2));
const lockFile = pgliteLockFile();
const lock = readLock(lockFile);
const say = (m) => console.log(`[db:unstick] ${m}`);

if (!lock) {
  say(fs.existsSync(lockFile) ? `unreadable lock file ${lockFile}; removing it` : "no PGlite dev database is running; nothing to do");
  fs.rmSync(lockFile, { force: true });
  process.exit(0);
}
if (!pidAlive(lock.pid)) {
  fs.rmSync(lockFile, { force: true });
  say(`removed the stale lock of pid ${lock.pid} (process gone). Data in ${lock.dataDir} is kept; start it again with pnpm db:dev or pnpm dev`);
  process.exit(0);
}
if (lock.kind !== "server" || !lock.controlPort || !lock.token) {
  say(`pid ${lock.pid} ("${lock.kind}") holds the data directory; it has no control channel. Wait for it to finish or stop it.`);
  process.exit(1);
}

try {
  const r = await fetch(`http://127.0.0.1:${lock.controlPort}/unstick`, {
    method: "POST",
    headers: { "x-pemira-token": lock.token },
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) throw new Error(`control channel answered ${r.status}`);
  const body = await r.json();
  say(`dropped ${body.dropped} connection(s)${body.before.inTransaction ? ", rolling back the open transaction" : ""}; committed data is untouched`);
  process.exit(0);
} catch (e) {
  say(`the server (pid ${lock.pid}) did not answer: ${e instanceof Error ? e.message : String(e)}`);
  if (!opts.force) {
    say("run `pnpm db:unstick --force` to stop it (committed data survives; uncommitted work is lost)");
    process.exit(2);
  }
  for (const sig of /** @type {const} */ (["SIGTERM", "SIGKILL"])) {
    try {
      process.kill(lock.pid, sig);
    } catch {
      break;
    }
    const end = Date.now() + 5000;
    while (Date.now() < end && pidAlive(lock.pid)) await new Promise((res) => setTimeout(res, 200));
    if (!pidAlive(lock.pid)) break;
  }
  if (pidAlive(lock.pid)) {
    say(`pid ${lock.pid} is still alive; stop it by hand`);
    process.exit(2);
  }
  fs.rmSync(lockFile, { force: true });
  say(`stopped pid ${lock.pid} and removed its lock; data in ${lock.dataDir} is kept`);
}
