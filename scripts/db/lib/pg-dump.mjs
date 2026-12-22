// pg_dump of schema public, run in a throwaway container of the target PostgreSQL image.
// The container is created first and started second. Creation is finished before an interrupt is handled, so there is
// never a container that the clean-up cannot name.
// The password, like the other connection values, reaches the container only on its stdin and is written to
// /dev/shm (memory): it is in no argument, no container setting (docker inspect) and no file on disk. The
// container has a read-only file system and no log driver, so Docker keeps no copy of the dump it prints.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { ensureImage, removeContainer } from "../docker-pg.mjs";

const PART = 8 * 1024 * 1024;

/** Constant: nothing is interpolated into it. $1 is the snapshot id. */
const SCRIPT = `set -eu
umask 077
d=/dev/shm/pemira
mkdir "$d"
IFS= read -r pass
printf '%s\\n' "$pass" > "$d/pgpass"
echo '[backup]' > "$d/service"
while IFS= read -r line && [ -n "$line" ]; do printf '%s\\n' "$line" >> "$d/service"; done
cat > "$d/ca.pem"
PGPASSFILE="$d/pgpass" PGSERVICEFILE="$d/service" exec pg_dump --no-password --dbname=service=backup --format=custom --schema=public --lock-wait-timeout=30000 --snapshot="$1"
`;

/**
 * @param {{ name: string, image: string, snapshot: string, hostNetwork: boolean }} o hostNetwork: a rehearsal, whose database is on this machine
 */
export function dumpArgs({ name, image, snapshot, hostNetwork }) {
  return ["create", "--rm", "-i", "--name", name, "--log-driver", "none", "--read-only", "--user", "postgres",
    ...(hostNetwork ? ["--network", "host"] : []), "--entrypoint", "sh", image, "-c", SCRIPT, "sh", snapshot];
}

/** What the script reads. @param {import("./remote-env.mjs").PgConfig} cfg */
export function dumpInput(cfg) {
  const service = {
    host: cfg.host,
    port: String(cfg.port),
    user: cfg.user,
    dbname: cfg.database,
    connect_timeout: "20",
    ...(cfg.ssl ? { sslmode: "verify-full", sslrootcert: "/dev/shm/pemira/ca.pem" } : { sslmode: "disable" }),
  };
  if ([cfg.password, ...Object.values(service)].some((v) => /[\r\n]/.test(v))) throw new Error("a connection value contains a line break");
  const password = cfg.password.replace(/[\\:]/g, "\\$&");
  return `*:*:*:*:${password}\n${Object.entries(service).map(([k, v]) => `${k}=${v}\n`).join("")}\n${(cfg.ssl && cfg.ssl.ca) || ""}`;
}

/**
 * Starts the dump. `parts` yields it in pieces and throws at the end if pg_dump did not succeed.
 * @param {import("./remote-env.mjs").PgConfig} cfg
 * @param {{ image: string, snapshot: string, hostNetwork: boolean }} o
 */
export function startDump(cfg, o) {
  const name = `pemira-next-dump-${randomBytes(4).toString("hex")}`;
  const input = dumpInput(cfg);
  /** @type {import("node:child_process").ChildProcessWithoutNullStreams | null} */
  let child = null;
  let created = false;
  const stop = () => {
    if (created) removeContainer(name);
    if (child && child.exitCode === null) child.kill("SIGKILL");
  };
  async function* parts() {
    ensureImage(o.image);
    const made = spawnSync("docker", dumpArgs({ name, ...o }), { encoding: "utf8", detached: true });
    if (made.status !== 0) throw new Error(`docker create ${o.image} failed: ${made.stderr || made.error?.message}`);
    created = true;
    const c = spawn("docker", ["start", "--attach", "--interactive", name], { stdio: "pipe" });
    child = c;
    let errors = "";
    c.stderr.on("data", (d) => {
      errors = (errors + d).slice(-4000);
    });
    c.stdin.on("error", () => {}); // reported by the exit status
    c.stdin.end(input);
    const exited = new Promise((resolve) => {
      c.once("error", (e) => resolve(e.message));
      c.once("close", (code, signal) => resolve(code ?? signal));
    });
    /** @type {Buffer[]} */
    let held = [];
    let size = 0;
    for await (const chunk of c.stdout) {
      held.push(chunk);
      size += chunk.length;
      if (size >= PART) {
        yield Buffer.concat(held);
        [held, size] = [[], 0];
      }
    }
    const status = await exited;
    if (status !== 0) throw new Error(`pg_dump failed (${status}): ${errors.trim().replace(/\s*\n\s*/g, " | ")}`);
    if (size > 0) yield Buffer.concat(held);
  }
  return { name, parts: parts(), stop };
}
