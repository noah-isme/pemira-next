#!/usr/bin/env node
// node scripts/db/docker-pg.mjs [--image postgres:17] -- <command> [args...]
//
// Starts a disposable PostgreSQL container (data on tmpfs, bound to 127.0.0.1 on a free port), runs the
// command with PEMIRA_TEST_DB=docker and PEMIRA_TEST_DATABASE_URL / PEMIRA_DRIFT_DATABASE_URL pointing at it,
// and removes the container afterwards, whatever happened. It only ever removes the container it created.
// Image: --image, else PEMIRA_TARGET_PG_IMAGE, else postgres:17 (the target test image; the oracle's is postgres:16).
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import net from "node:net";
import { parseArgs } from "./lib/db.mjs";

export const TARGET_PG_IMAGE = "postgres:17";

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = /** @type {net.AddressInfo} */ (s.address());
      s.close(() => resolve(port));
    });
  });

/** Pulls the image if it is not here yet, as a step of its own that Ctrl-C can stop: nothing exists to clean up. */
export function ensureImage(/** @type {string} */ image) {
  if (spawnSync("docker", ["image", "inspect", image], { stdio: "ignore" }).status === 0) return;
  const r = spawnSync("docker", ["pull", image], { stdio: ["ignore", "inherit", "inherit"] });
  if (r.status !== 0) throw new Error(`docker pull ${image} failed`);
}

/**
 * Removes a container, trying again until Docker says it is gone (`rm -f` also succeeds when there is none).
 * `detached` takes the child out of this process group, but only once it has started: a second Ctrl-C that arrives
 * in between kills it before it has removed anything.
 */
export function removeContainer(/** @type {string} */ name) {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (spawnSync("docker", ["rm", "-f", name], { stdio: "ignore", detached: true }).status === 0) return;
  }
  console.error(`could not remove the container ${name}; remove it with: docker rm -f ${name}`);
}

/**
 * @param {{ image?: string, log?: (m: string) => void, runArgs?: string[], name?: string }} [opts]
 *   runArgs: more options of `docker run`. name: given by a caller that removes the container itself when interrupted;
 *   `docker run` then runs in its own process group, so Ctrl-C cannot cut it off with the container half made.
 * @returns {Promise<{ url: string, name: string, image: string, stop: () => void }>}
 */
export async function startDockerPostgres({ image = process.env.PEMIRA_TARGET_PG_IMAGE ?? TARGET_PG_IMAGE, log = () => {}, runArgs = [], name: chosen } = {}) {
  const port = await freePort();
  const name = chosen ?? `pemira-next-pg-tmp-${randomBytes(4).toString("hex")}`;
  const r = spawnSync(
    "docker",
    ["run", "-d", "--rm", "--name", name, "-e", "POSTGRES_PASSWORD=localdev", "-e", "POSTGRES_DB=pemira",
      "-p", `127.0.0.1:${port}:5432`, "--tmpfs", "/var/lib/postgresql/data:rw", ...runArgs, image],
    { encoding: "utf8", detached: chosen !== undefined },
  );
  if (r.status !== 0) throw new Error(`docker run ${image} failed: ${r.stderr || r.error?.message}`);
  const stop = () => removeContainer(name);
  const url = `postgres://postgres:localdev@127.0.0.1:${port}/pemira?sslmode=disable`;
  // The entrypoint starts a temporary server for initdb and then restarts: wait for two clean probes.
  const { default: pg } = await import("pg");
  const end = Date.now() + 60_000;
  let ok = 0;
  while (Date.now() < end) {
    const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 1000 });
    try {
      await c.connect();
      await c.query("SELECT 1");
      ok++;
      if (ok >= 2) break;
    } catch {
      ok = 0;
    } finally {
      await c.end().catch(() => {});
    }
    await new Promise((res) => setTimeout(res, 500));
  }
  if (ok < 2) {
    stop();
    throw new Error(`postgres container ${name} did not become ready`);
  }
  log(`${image} as ${name} on 127.0.0.1:${port}`);
  return { url, name, image, stop };
}

if (process.argv[1]?.endsWith("docker-pg.mjs")) {
  const { opts, rest } = parseArgs(process.argv.slice(2));
  if (rest.length === 0) {
    console.error("usage: node scripts/db/docker-pg.mjs [--image postgres:17] -- <command> [args...]");
    process.exit(2);
  }
  let pgc;
  try {
    pgc = await startDockerPostgres({ image: typeof opts.image === "string" ? opts.image : undefined, log: (m) => console.log(`[docker-pg] ${m}`) });
  } catch (e) {
    console.error(`[docker-pg] ${e instanceof Error ? e.message : String(e)}`);
    process.exit(2);
  }
  const child = spawn(rest[0], rest.slice(1), {
    stdio: "inherit",
    shell: process.platform === "win32",
    env: { ...process.env, PEMIRA_TEST_DB: "docker", PEMIRA_TEST_DATABASE_URL: pgc.url, PEMIRA_DRIFT_DATABASE_URL: pgc.url },
  });
  const cleanup = () => pgc.stop();
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
  // A command that cannot be started emits no "exit"; without this the container would stay behind.
  child.on("error", (e) => {
    cleanup();
    console.error(`[docker-pg] cannot start ${rest[0]}: ${e.message}; removed ${pgc.name}`);
    process.exit(2);
  });
  child.on("exit", (code, signal) => {
    cleanup();
    console.log(`[docker-pg] removed ${pgc.name}`);
    process.exit(code ?? (signal ? 1 : 0));
  });
}
