#!/usr/bin/env node
// pnpm db:restore:local --archive <file> --identity <private key file> [--out <new directory>] [--keep-db]
//
// Opens a backup of db:backup:remote and proves it can be restored: the dump goes into a disposable PostgreSQL
// container started here (data in memory, on 127.0.0.1) and is compared with the manifest, as is every object.
// It takes no database address and reads no .env file, so it cannot write anywhere else.
// Objects are written to disk only with --out; without it they are hashed in memory. The database is removed before
// it exits, unless --keep-db. What stays with --out or --keep-db is UNENCRYPTED until you remove it; a failed or
// interrupted run removes all of it. A backup that is itself intact but lacks files the database points at (they
// were not in Storage) is a problem too, yet its data is kept where you asked: it is all there is.
// Exit 0: verified. 1: differs from the manifest, or files are missing from the backup. 2: error. 3: refused.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { Decrypter } from "age-encryption";
import { ensureImage, removeContainer, startDockerPostgres, TARGET_PG_IMAGE } from "./docker-pg.mjs";
import { FORMAT, missingObjects, newPathOutsideProject, onInterrupt, readTar, referencedObjects, sha256, somePaths, STABLE_TEXT, tableRecords } from "./lib/backup-format.mjs";
import { openPg, parseArgs } from "./lib/db.mjs";
import { appliedMigrations } from "./lib/migrate.mjs";
import { RefusedError } from "./lib/remote-cli.mjs";

/** Roles a dump of a Supabase project grants to; they must exist before it is restored. */
const ROLES = ["anon", "authenticated", "service_role", "supabase_admin"];
const DAMAGED = "the archive cannot be read: wrong key, or the file is damaged or cut off";

/** @param {string} file */
function readIdentity(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    throw new RefusedError("--identity cannot be read");
  }
  const key = text.split("\n").map((l) => l.trim()).find((l) => l.startsWith("AGE-SECRET-KEY-"));
  if (!key) throw new RefusedError("--identity holds no age private key (AGE-SECRET-KEY-...)");
  return key;
}

/** The decrypted bytes; every failure of age or of the file is reported as one message. @param {string} archive @param {string} identity */
async function decrypt(archive, identity) {
  const d = new Decrypter();
  d.addIdentity(identity);
  let plain;
  try {
    plain = await d.decrypt(/** @type {ReadableStream<Uint8Array>} */ (/** @type {unknown} */ (Readable.toWeb(fs.createReadStream(archive)))));
  } catch {
    throw new Error(DAMAGED);
  }
  return (async function* () {
    try {
      yield* /** @type {AsyncIterable<Uint8Array>} */ (/** @type {unknown} */ (plain));
    } catch {
      throw new Error(DAMAGED);
    }
  })();
}

/** pg_restore inside the container, fed on stdin. @param {string} container */
function startRestore(container) {
  const c = spawn("docker", ["exec", "-i", container, "pg_restore", "--username=postgres", "--dbname=pemira", "--exit-on-error"], { stdio: ["pipe", "ignore", "pipe"] });
  let errors = "";
  c.stderr.on("data", (d) => {
    errors = (errors + d).slice(-4000);
  });
  c.stdin.on("error", () => {}); // reported by the exit status
  const exited = new Promise((resolve) => {
    c.once("error", (e) => resolve(e.message));
    c.once("close", (code, signal) => resolve(code ?? signal));
  });
  const failure = async () => {
    const status = await exited;
    // Only pg_restore's own lines: the server's CONTEXT lines quote rows.
    return new Error(`pg_restore failed (${status}): ${errors.split("\n").filter((l) => l.startsWith("pg_restore:")).join(" | ")}`);
  };
  return {
    write: async (/** @type {Buffer} */ chunk) => {
      if (!c.stdin.write(chunk)) await Promise.race([new Promise((r) => c.stdin.once("drain", () => r(undefined))), exited]);
      if (c.exitCode !== null && c.exitCode !== 0) throw await failure();
    },
    finish: async () => {
      c.stdin.end();
      if ((await exited) !== 0) throw await failure();
    },
    kill: () => void c.kill("SIGKILL"),
  };
}

/** Where an object goes below the folder. A path that would leave its bucket's folder is refused. */
function objectFile(/** @type {string} */ folder, /** @type {string} */ bucket, /** @type {string} */ name) {
  const parts = [bucket, ...name.split("/")];
  if (parts.some((p) => p === "" || p === "." || p === ".." || p.includes("\0") || p.includes(path.sep))) {
    throw new Error("the manifest names an object with an unsafe path");
  }
  return path.join(folder, "buckets", ...parts);
}

/**
 * @param {{ archive: string, identityFile: string, out?: string, keepDb?: boolean, say: (m: string) => void, image?: string,
 *   onRestored?: (r: { url: string, folder: string | null, manifest: import("./lib/backup-format.mjs").Manifest }) => Promise<void> }} o
 *   onRestored: called after a successful verification, before anything is removed
 * @returns {Promise<{ problems: string[], manifest: import("./lib/backup-format.mjs").Manifest, url: string | null, container: string | null, folder: string | null }>}
 */
export async function restoreLocal({ archive, identityFile, out, keepDb = false, say, image = TARGET_PG_IMAGE, onRestored }) {
  const identity = readIdentity(identityFile);
  const given = out === undefined ? null : newPathOutsideProject(out, "--out");
  if (!fs.statSync(archive, { throwIfNoEntry: false })?.isFile()) throw new RefusedError("--archive is not a file");
  const plain = await decrypt(archive, identity); // a wrong key stops here, before anything is made

  // Named before it exists, so that an interrupt at any moment can remove it.
  const container = `pemira-next-restore-${randomBytes(4).toString("hex")}`;
  /** @type {ReturnType<typeof startRestore> | null} */
  let restore = null;
  /** @type {string | null} */
  let folder = null;
  let keep = false;
  const guard = onInterrupt(() => {
    restore?.kill();
    if (folder && !keep) fs.rmSync(folder, { recursive: true, force: true });
    if (!(keep && keepDb)) removeContainer(container);
  });
  try {
    if (given) {
      fs.mkdirSync(given, { mode: 0o700 });
      folder = given;
      fs.mkdirSync(path.join(folder, "staging"), { mode: 0o700 });
    }
    const staging = folder && path.join(folder, "staging");
    ensureImage(image);
    // No log driver: the server's error messages quote rows.
    const pg = await startDockerPostgres({ image, log: say, runArgs: ["--log-driver", "none"], name: container });
    const db = await openPg(pg.url);
    // A container that dies must fail the next statement, not end the process before the staging folder is removed.
    db.raw.on("error", () => {});
    try {
      for (const role of ROLES) await db.exec(`CREATE ROLE ${role} NOLOGIN`);
      await db.exec("DROP SCHEMA public CASCADE"); // the dump creates it
      restore = startRestore(pg.name);

      const dumpHash = createHash("sha256");
      let dumpBytes = 0;
      let parts = 0;
      let dumping = true;
      /** @type {Map<string, { bytes: number, sha256: string }>} */
      const objects = new Map();
      /** @type {import("./lib/backup-format.mjs").Manifest | null} */
      let manifest = null;
      for await (const { name, body } of readTar(plain)) {
        if (manifest) throw new Error("the archive has entries after its manifest");
        if (dumping && /^dump\/\d{6}$/.test(name)) {
          dumpHash.update(body);
          dumpBytes += body.length;
          parts++;
          await restore.write(body);
          continue;
        }
        if (dumping) {
          await restore.finish();
          dumping = false;
        }
        if (name === "manifest.json") manifest = JSON.parse(body.toString("utf8"));
        else if (/^objects\/\d{6}$/.test(name)) {
          if (staging) fs.writeFileSync(path.join(staging, path.basename(name)), body, { mode: 0o600, flag: "wx" });
          objects.set(name, { bytes: body.length, sha256: sha256(body) });
        } else throw new Error("the archive has an unexpected entry");
      }
      if (!manifest) throw new Error("the archive has no manifest");
      if (manifest.format !== FORMAT) throw new Error(`the archive has format ${manifest.format}; this command reads ${FORMAT}`);

      /** @type {string[]} */
      const problems = [];
      if (dumpBytes !== manifest.dump.bytes || parts !== manifest.dump.parts || dumpHash.digest("hex") !== manifest.dump.sha256) problems.push("the dump differs from the manifest's checksum");
      if (objects.size !== manifest.objects.length) problems.push(`${objects.size} objects in the archive, ${manifest.objects.length} in the manifest`);
      for (const [role, b] of Object.entries(manifest.buckets)) {
        const n = manifest.objects.filter((o) => o.role === role).length;
        if (n !== b.objects) problems.push(`bucket ${b.name}: ${n} objects listed, ${b.objects} counted`);
      }
      for (const o of manifest.objects) {
        const got = objects.get(o.entry);
        if (!got || got.sha256 !== o.sha256 || got.bytes !== o.bytes) {
          problems.push(`an object of bucket ${o.bucket} is missing or differs (${o.entry})`);
          continue;
        }
        const file = objectFile(folder ?? "", o.bucket, o.path); // also checks the path when nothing is written
        if (!staging) continue;
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.renameSync(path.join(staging, path.basename(o.entry)), file);
      }
      if (staging) fs.rmSync(staging, { recursive: true, force: true });

      await db.exec("BEGIN READ ONLY");
      for (const sql of STABLE_TEXT) await db.exec(sql);
      const tables = await tableRecords(db);
      const migrations = await appliedMigrations(db);
      const referenced = await referencedObjects(db);
      await db.exec("ROLLBACK");
      for (const t of new Set([...Object.keys(manifest.tables), ...Object.keys(tables)])) {
        const [want, have] = [manifest.tables[t], tables[t]];
        if (!want || !have) problems.push(`${t}: ${want ? "missing after the restore" : "not in the manifest"}`);
        else if (want.rows !== have.rows) problems.push(`${t}: ${have.rows} rows, the manifest says ${want.rows}`);
        else if (want.digest !== have.digest) problems.push(`${t}: the rows differ from the source`);
      }
      const list = (/** @type {Record<string, unknown>[]} */ l) => l.map((r) => `${r.filename} ${r.checksum}`).join(", ");
      if (migrations.length === 0 || list(migrations) !== list(manifest.migrations)) problems.push("the migration bookkeeping is missing or differs from the manifest");

      // Apart from the others: the archive is as it was written, but what it was written from lacked these files.
      const missing = Object.entries(missingObjects(referenced, manifest.objects)).map(
        ([role, paths]) => `bucket ${manifest.buckets[role]?.name ?? role}: files the database points at are not in the backup: ${somePaths(paths)}`,
      );

      say(`backup of ${manifest.source}, made ${manifest.createdAt}`);
      for (const [t, r] of Object.entries(tables)) if (r.rows > 0) say(`  ${t}: ${r.rows} row(s)`);
      for (const b of Object.values(manifest.buckets)) say(`  bucket ${b.name}: ${b.objects} object(s)`);
      say(`  migrations: ${manifest.migrations.map((m) => m.filename).join(", ")}`);
      if (manifest.unsealedBallots) say("WARNING: this backup holds unsealed ballots in the order they arrived; delete every copy once a backup made after the seal is verified");
      for (const p of [...problems, ...missing]) say(`PROBLEM: ${p}`);
      if (problems.length === 0 && missing.length === 0) {
        say("VERIFIED: rows, objects, checksums and migration bookkeeping match the manifest, and no file the database points at is missing");
        await onRestored?.({ url: pg.url, folder, manifest });
      }
      keep = problems.length === 0;
      const kept = { url: keep && keepDb ? pg.url : null, container: keep && keepDb ? pg.name : null, folder: keep ? folder : null };
      if (kept.folder) say(`files (UNENCRYPTED, delete when done): ${kept.folder}/buckets`);
      if (kept.container) say(`database (UNENCRYPTED, remove with: docker rm -f ${kept.container}): docker exec -it ${kept.container} psql -U postgres pemira`);
      return { problems: [...problems, ...missing], manifest, ...kept };
    } finally {
      await db.close();
    }
  } finally {
    guard.cleanup();
    guard.off();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const say = (/** @type {string} */ m) => console.log(`[db:restore:local] ${m}`);
  try {
    const { opts, rest } = parseArgs(process.argv.slice(2));
    const usage = "usage: pnpm db:restore:local --archive <file> --identity <private key file> [--out <new directory>] [--keep-db]";
    const known = Object.entries(opts).every(([k, v]) => (k === "keep-db" ? v === true : ["archive", "identity", "out"].includes(k) && typeof v === "string"));
    if (rest.length > 0 || !known || typeof opts.archive !== "string" || typeof opts.identity !== "string") throw new RefusedError(usage);
    const r = await restoreLocal({ archive: opts.archive, identityFile: opts.identity, out: typeof opts.out === "string" ? opts.out : undefined, keepDb: opts["keep-db"] === true, say });
    process.exitCode = r.problems.length === 0 ? 0 : 1;
  } catch (e) {
    console.error(`[db:restore:local] ${e instanceof RefusedError ? "REFUSED: " : ""}${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = e instanceof RefusedError ? 3 : 2;
  }
}
