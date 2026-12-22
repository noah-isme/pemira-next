// Single-process lock for the PGlite data directory (`.pglite/server.lock`).
// PGlite has no lock of its own: a second process opening the same data directory hangs (and could corrupt it),
// so every script that opens `.pglite/data` takes this lock first. A lock whose process is gone (crash, kill -9)
// is stale and is removed by the next process that wants it; data is never deleted for that.
import fs from "node:fs";
import path from "node:path";

/**
 * @typedef {{ pid: number, kind: string, startedAt: string, dataDir: string,
 *   port?: number, controlPort?: number, token?: string }} LockInfo
 */

export class AlreadyRunningError extends Error {
  /** @param {LockInfo} info @param {string} lockFile */
  constructor(info, lockFile) {
    const what = info.kind === "server" ? `the PGlite dev database server (port ${info.port ?? "?"})` : `"${info.kind}"`;
    super(
      `The PGlite data directory ${info.dataDir} is already in use by ${what}, pid ${info.pid}, since ${info.startedAt}. ` +
        "Only one process may open it. Stop that process first (Ctrl-C in its terminal), or run `pnpm db:unstick` " +
        `if it is stuck. Lock file: ${lockFile}`,
    );
    this.name = "AlreadyRunningError";
    this.info = info;
  }
}

/** @param {number} pid */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== "EPERM") return false;
  }
  // After a reboot the pid may belong to an unrelated process: on Linux, require a node process.
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    return /node|pglite/i.test(cmd);
  } catch {
    return true; // no /proc (macOS, Windows): trust kill(0)
  }
}

/** @param {string} lockFile @returns {LockInfo | null} */
export function readLock(lockFile) {
  try {
    return JSON.parse(fs.readFileSync(lockFile, "utf8"));
  } catch {
    return null;
  }
}

/**
 * @param {string} lockFile
 * @param {Omit<LockInfo, "pid" | "startedAt">} info
 * @param {(m: string) => void} [log]
 * @returns {{ update: (extra: Partial<LockInfo>) => void, release: () => void }}
 */
export function acquireLock(lockFile, info, log = () => {}) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  /** @type {LockInfo} */
  const mine = { ...info, pid: process.pid, startedAt: new Date().toISOString() };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFile, "wx", 0o600);
      fs.writeSync(fd, JSON.stringify(mine));
      fs.closeSync(fd);
      let released = false;
      return {
        update(extra) {
          Object.assign(mine, extra);
          fs.writeFileSync(lockFile, JSON.stringify(mine), { mode: 0o600 });
        },
        release() {
          if (released) return;
          released = true;
          const cur = readLock(lockFile);
          if (cur && cur.pid === process.pid) fs.rmSync(lockFile, { force: true });
        },
      };
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code !== "EEXIST") throw e;
      const cur = readLock(lockFile);
      if (cur && pidAlive(cur.pid) && cur.pid !== process.pid) throw new AlreadyRunningError(cur, lockFile);
      log(`removing stale lock ${lockFile} (pid ${cur?.pid ?? "?"} is gone); the data directory is kept`);
      fs.rmSync(lockFile, { force: true });
    }
  }
  throw new Error(`could not acquire ${lockFile}`);
}
