#!/usr/bin/env node
// pnpm db:backup:remote --out <new directory> --recipient-file <public key> [--include-unsealed-ballot-order] [--rehearse-local]
//                                                                                                read-only on the remote
//
// One age-encrypted archive (lib/backup-format.mjs) of schema public and of the objects of the app's four buckets,
// with a manifest of row counts, object counts and checksums. The rows are counted and pg_dump reads in the same
// snapshot, in a READ ONLY transaction. Nothing is written to the project, and nothing unencrypted to this
// machine: the dump and the objects go from memory into the encryption. A failed or interrupted run removes the
// directory it made. No secret is needed to encrypt; only the private key opens the archive.
// Refused while an election has votes and is not sealed, unless --include-unsealed-ballot-order: the votes table then
// still lies in the order of arrival, which a backup would keep for ever next to each voter's voting time.
// Every file the database points at is looked for among the downloaded ones; the archive is kept when some are not.
// Exit 0: written. 1: written, but files are missing from Storage. 2: error. 3: refused.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { Encrypter } from "age-encryption";
import { ensureImage, TARGET_PG_IMAGE } from "./docker-pg.mjs";
import { entryName, FORMAT, missingObjects, newPathOutsideProject, onInterrupt, referencedObjects, sha256, somePaths, STABLE_TEXT, tableRecords, TAR_END, tarEntry } from "./lib/backup-format.mjs";
import { serverVersionNum } from "./lib/db.mjs";
import { appliedMigrations } from "./lib/migrate.mjs";
import { startDump } from "./lib/pg-dump.mjs";
import { openRemote, readOnly, RefusedError, runRemoteCommand } from "./lib/remote-cli.mjs";
import { resolveKey, resolveRemoteApi, resolveRemoteDatabase } from "./lib/remote-env.mjs";
import { bucketSpecs } from "./lib/storage-admin.mjs";
import { downloadObject, listObjects, requireBucket } from "./lib/storage-read.mjs";

/** A bucket of the same Supabase project that is not this app's: never read. */
const FOREIGN_BUCKET = "pemira";

/** @param {string} file @returns {string[]} the public keys in it, one per line, # comments ignored */
export function readRecipients(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    throw new RefusedError("--recipient-file cannot be read");
  }
  if (text.includes("AGE-SECRET-KEY-")) throw new RefusedError("--recipient-file holds a PRIVATE key; give the public key (the .pub file)");
  const out = text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  if (out.length === 0 || out.some((r) => !/^age1[0-9a-z]+$/.test(r))) throw new RefusedError("--recipient-file must hold age public keys (age1...), one per line");
  return out;
}

/**
 * @param {{
 *   db: import("./lib/db.mjs").Adapter, connection: import("./lib/remote-env.mjs").PgConfig, rehearse: boolean, source: string,
 *   storage: import("./lib/storage-admin.mjs").StorageTarget, buckets: { role: string, name: string }[],
 *   recipients: string[], out: string, say: (m: string) => void, includeUnsealedBallotOrder?: boolean, image?: string }} o
 * @returns {Promise<{ file: string, manifest: import("./lib/backup-format.mjs").Manifest, missing: Record<string, string[]> }>}
 */
export async function backupRemote({ db, connection, rehearse, source, storage, buckets, recipients, out, say, includeUnsealedBallotOrder = false, image = TARGET_PG_IMAGE }) {
  if (buckets.some((b) => b.name === FOREIGN_BUCKET)) throw new RefusedError(`a SUPABASE_*_BUCKET variable names the bucket "${FOREIGN_BUCKET}", which is not the app's`);
  if (!rehearse && !(connection.ssl && connection.ssl.ca)) throw new RefusedError("set SUPABASE_DB_CA_FILE to the project's CA certificate: pg_dump verifies the server with it");
  const directory = newPathOutsideProject(out, "--out");
  const serverVersion = await serverVersionNum(db);
  const client = Number(/:(\d+)/.exec(image)?.[1]);
  if (Math.floor(serverVersion / 10000) > client) throw new RefusedError(`the server is PostgreSQL ${Math.floor(serverVersion / 10000)}, newer than pg_dump of ${image}`);
  for (const b of buckets) await requireBucket(storage, b.name);

  const encrypter = new Encrypter();
  for (const r of recipients) encrypter.addRecipient(r);

  /** @type {ReturnType<typeof startDump> | null} */
  let dump = null;
  let made = false;
  /** @type {Record<string, string[]>} */
  let missing = {};
  // Listening before the directory exists; it is removed only if this run made it, and only if the run fails.
  const guard = onInterrupt(() => {
    dump?.stop();
    if (made) fs.rmSync(directory, { recursive: true, force: true });
  });
  try {
    fs.mkdirSync(directory, { mode: 0o700 });
    made = true;
    const createdAt = new Date().toISOString();
    const name = `pemira-backup-${createdAt.replace(/[-:]|\.\d+/g, "")}.tar.age`;
    const file = path.join(directory, name);
    const manifest = await readOnly(db, async () => {
      for (const sql of [...STABLE_TEXT, "SET LOCAL idle_in_transaction_session_timeout = 0"]) await db.exec(sql);
      const migrations = await appliedMigrations(db);
      if (migrations.length === 0) throw new RefusedError("there is no migration bookkeeping: this is not this app's database");
      const unsealed = await db.query("SELECT e.id FROM public.elections e WHERE e.sealed_at IS NULL AND EXISTS (SELECT 1 FROM public.votes v WHERE v.election_id = e.id) ORDER BY 1");
      if (unsealed.length > 0 && !includeUnsealedBallotOrder) {
        throw new RefusedError(
          `election ${unsealed.map((e) => e.id).join(", ")} has votes that are not sealed yet, and a backup made now keeps for ever the order in which the ballots arrived, next to each voter's voting time, which can show who voted for whom: seal first, or give --include-unsealed-ballot-order`,
        );
      }
      if (unsealed.length > 0) say("WARNING: this backup will hold unsealed ballots in the order they arrived; delete every copy once a backup made after the seal is verified");
      const referenced = await referencedObjects(db);
      const [{ snapshot }] = await db.query("SELECT pg_export_snapshot() AS snapshot");
      const tables = await tableRecords(db);
      say(`${Object.keys(tables).length} tables, ${Object.values(tables).reduce((a, t) => a + t.rows, 0)} rows`);

      /** @type {import("./lib/backup-format.mjs").Manifest} */
      const m = {
        format: FORMAT, createdAt, source, serverVersion,
        dump: { bytes: 0, sha256: "", parts: 0 },
        tables,
        unsealedBallots: unsealed.length > 0,
        missingObjects: {},
        migrations: migrations.map((r) => ({ filename: String(r.filename), checksum: String(r.checksum) })),
        buckets: {},
        objects: [],
      };
      const started = startDump(connection, { image, snapshot: String(snapshot), hostNetwork: rehearse });
      dump = started;
      async function* archive() {
        const hash = createHash("sha256");
        for await (const part of started.parts) {
          hash.update(part);
          m.dump.bytes += part.length;
          yield* tarEntry(entryName("dump", m.dump.parts++), part);
        }
        m.dump.sha256 = hash.digest("hex");
        say(`schema public dumped: ${m.dump.bytes} bytes`);
        for (const b of buckets) {
          const paths = await listObjects(storage, b.name);
          for (const p of paths) {
            const { body, contentType } = await downloadObject(storage, b.name, p);
            const entry = entryName("objects", m.objects.length);
            m.objects.push({ entry, role: b.role, bucket: b.name, path: p, bytes: body.length, sha256: sha256(body), contentType });
            yield* tarEntry(entry, body);
          }
          m.buckets[b.role] = { name: b.name, objects: paths.length };
          say(`bucket ${b.name}: ${paths.length} object(s)`);
        }
        missing = missingObjects(referenced, m.objects);
        m.missingObjects = Object.fromEntries(Object.entries(missing).map(([role, paths]) => [role, paths.length]));
        yield* tarEntry("manifest.json", Buffer.from(JSON.stringify(m, null, 1)));
        yield TAR_END;
      }
      const encrypted = await encrypter.encrypt(/** @type {ReadableStream<Uint8Array>} */ (ReadableStream.from(archive())));
      await pipeline(Readable.fromWeb(/** @type {any} */ (encrypted)), fs.createWriteStream(`${file}.partial`, { flags: "wx", mode: 0o600, flush: true }));
      return m;
    });
    fs.renameSync(`${file}.partial`, file);
    const hash = createHash("sha256");
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    say(`written: ${file} (${fs.statSync(file).size} bytes, sha256 ${hash.digest("hex")})`);
    say("verify it now: pnpm db:restore:local --archive <this file> --identity <private key file>");
    for (const [role, paths] of Object.entries(missing)) {
      say(`WARNING: bucket ${manifest.buckets[role]?.name ?? role}: files the database points at are NOT in Storage: ${somePaths(paths)}`);
    }
    if (Object.keys(missing).length > 0) {
      say("WARNING: the archive is kept but INCOMPLETE. A file deleted or replaced while the backup ran, after the database was read, is listed here too: if the app was in use, run the backup again. Otherwise these files are gone from Storage.");
    }
    return { file, manifest, missing };
  } catch (e) {
    guard.cleanup();
    throw e;
  } finally {
    guard.off();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runRemoteCommand("db:backup:remote", { flags: ["include-unsealed-ballot-order"], values: ["out", "recipient-file"] }, async ({ opts, env, rehearse, target, say }) => {
    if (typeof opts.out !== "string" || typeof opts["recipient-file"] !== "string") {
      throw new RefusedError("usage: pnpm db:backup:remote --out <new directory outside the project folder> --recipient-file <public key file> [--include-unsealed-ballot-order]");
    }
    const recipients = readRecipients(opts["recipient-file"]);
    const connection = resolveRemoteDatabase({ rehearse, env }).session;
    const storage = { url: resolveRemoteApi({ rehearse, env }).url, key: resolveKey(env, "SUPABASE_SECRET_KEY", rehearse) };
    const buckets = bucketSpecs(env);
    ensureImage(TARGET_PG_IMAGE); // before the snapshot: a slow download would leave its transaction idle
    const db = await openRemote(connection);
    try {
      say(`server: PostgreSQL ${Math.floor((await serverVersionNum(db)) / 10000)}`);
      const includeUnsealedBallotOrder = opts["include-unsealed-ballot-order"] === true;
      const { missing } = await backupRemote({ db, connection, rehearse, source: target, storage, buckets, recipients, out: opts.out, say, includeUnsealedBallotOrder });
      return Object.keys(missing).length > 0 ? 1 : 0;
    } finally {
      await db.close();
    }
  });
}
