// What db:backup:remote writes and db:restore:local reads (plan step 36): one age-encrypted tar archive with
//   dump/000000, dump/000001, ...   pg_dump custom format of schema public, cut into pieces (concatenate them)
//   objects/000000, ...             the Storage objects; manifest.json says which bucket and path each one is
//   manifest.json                   last, because sizes and checksums are known only after streaming
// Entry names are ours and short, so plain ustar is enough and `age -d ... | tar -x` opens it without this code.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { projectRoot } from "./db.mjs";
import { RefusedError } from "./remote-cli.mjs";

export const FORMAT = 1;
/** Largest entry accepted: above the 50 MB upload limit of Supabase Free. */
const MAX_ENTRY = 64 * 1024 * 1024;

/**
 * @typedef {{ entry: string, role: string, bucket: string, path: string, bytes: number, sha256: string, contentType: string }} ObjectRecord
 * @typedef {{ rows: number, digest: string }} TableRecord
 * @typedef {{ format: number, createdAt: string, source: string, serverVersion: number,
 *   dump: { bytes: number, sha256: string, parts: number }, tables: Record<string, TableRecord>,
 *   unsealedBallots: boolean, missingObjects: Record<string, number>,
 *   migrations: { filename: string, checksum: string }[],
 *   buckets: Record<string, { name: string, objects: number }>, objects: ObjectRecord[] }} Manifest
 */

export const sha256 = (/** @type {Buffer} */ b) => createHash("sha256").update(b).digest("hex");
export const entryName = (/** @type {string} */ folder, /** @type {number} */ i) => `${folder}/${String(i).padStart(6, "0")}`;

/** One tar entry: header, content, padding. @param {string} name @param {Buffer} body @returns {Buffer[]} */
export function tarEntry(name, body) {
  if (Buffer.byteLength(name) > 100 || body.length > MAX_ENTRY) throw new Error(`cannot archive ${name}`);
  const h = Buffer.alloc(512);
  const octal = (/** @type {number} */ n, /** @type {number} */ at, /** @type {number} */ len) => h.write(`${n.toString(8).padStart(len - 1, "0")}\0`, at);
  h.write(name, 0);
  octal(0o600, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(body.length, 124, 12);
  octal(Math.floor(Date.now() / 1000), 136, 12);
  h.fill(" ", 148, 156);
  h.write("0", 156);
  h.write("ustar\x0000", 257);
  octal(h.reduce((a, b) => a + b, 0), 148, 7);
  return [h, body, Buffer.alloc((512 - (body.length % 512)) % 512)];
}

export const TAR_END = Buffer.alloc(1024);

/**
 * Reads a tar written by tarEntry. Holds one entry in memory at a time. A cut-off archive throws.
 * @param {AsyncIterable<Uint8Array>} source
 * @returns {AsyncGenerator<{ name: string, body: Buffer }>}
 */
export async function* readTar(source) {
  const it = source[Symbol.asyncIterator]();
  /** @type {Buffer} */
  let rest = Buffer.alloc(0);
  const take = async (/** @type {number} */ n) => {
    const parts = [rest];
    let have = rest.length;
    while (have < n) {
      const { value, done } = await it.next();
      if (done) throw new Error("the archive ends in the middle of an entry");
      parts.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      have += value.byteLength;
    }
    const all = parts.length === 1 ? rest : Buffer.concat(parts);
    rest = all.subarray(n);
    return all.subarray(0, n);
  };
  for (;;) {
    const h = await take(512);
    if (h.every((b) => b === 0)) break;
    const name = h.toString("utf8", 0, 100).replace(/\0.*$/s, "");
    const size = parseInt(h.toString("ascii", 124, 135), 8);
    if (!Number.isInteger(size) || size < 0 || size > MAX_ENTRY) throw new Error("the archive has a damaged entry header");
    const body = Buffer.from(await take(size));
    await take((512 - (size % 512)) % 512);
    yield { name, body };
  }
  // Read to the end: age reports a truncated file only at its last block.
  while (!(await it.next()).done);
}

/** Session settings under which a row's text is the same on the project and on the restore. */
export const STABLE_TEXT = [
  "SET LOCAL search_path = public",
  "SET LOCAL TimeZone = 'UTC'",
  "SET LOCAL DateStyle = 'ISO, MDY'",
  "SET LOCAL IntervalStyle = 'postgres'",
  "SET LOCAL extra_float_digits = 1",
  "SET LOCAL bytea_output = 'hex'",
];

/**
 * Row count and a digest of the rows (independent of their order) of every table of public.
 * Call inside a transaction that has run STABLE_TEXT.
 * @param {import("./db.mjs").Adapter} db
 * @returns {Promise<Record<string, TableRecord>>}
 */
export async function tableRecords(db) {
  const tables = await db.query(
    `SELECT format('%I.%I', n.nspname, c.relname) AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition ORDER BY 1`,
  );
  /** @type {Record<string, TableRecord>} */
  const out = {};
  for (const { name } of tables) {
    const [r] = await db.query(
      `SELECT count(*)::int AS rows, md5(coalesce(string_agg(h, '' ORDER BY h), '')) AS digest FROM (SELECT md5(t::text) AS h FROM ${name} AS t) s`,
    );
    out[String(name)] = { rows: Number(r.rows), digest: String(r.digest) };
  }
  return out;
}

/**
 * The absolute form of a path that does not exist yet and is outside the project folder (the parent of this
 * repository, so also outside the old apps beside it). Refuses otherwise.
 * @param {string} given @param {string} option
 */
export function newPathOutsideProject(given, option) {
  const absolute = path.resolve(given);
  let parent;
  try {
    parent = fs.realpathSync(path.dirname(absolute));
  } catch {
    throw new RefusedError(`${option}: the folder above it does not exist`);
  }
  const out = path.join(parent, path.basename(absolute));
  const rel = path.relative(fs.realpathSync(path.dirname(projectRoot)), out);
  if (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) throw new RefusedError(`${option} must be outside the project folder`);
  if (fs.lstatSync(out, { throwIfNoEntry: false })) throw new RefusedError(`${option} already exists; name a new one`);
  return out;
}

/**
 * Runs `cleanup` (synchronous) once: on an interrupt, or when the caller says so. `process.on`, not `once`: one Ctrl-C
 * reaches this process twice (from the terminal and again from pnpm), and with no listener left the second one
 * would kill it in the middle of the clean-up. Call `cleanup` before `off`, for the same reason.
 * @param {() => void} cleanup
 * @returns {{ cleanup: () => void, off: () => void }}
 */
export function onInterrupt(cleanup) {
  const signals = /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"]);
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    cleanup();
  };
  const handler = () => {
    run();
    process.exit(130);
  };
  for (const s of signals) process.on(s, handler);
  return {
    cleanup: run,
    off: () => {
      for (const s of signals) process.off(s, handler);
    },
  };
}

/** The columns that name a Storage object, by bucket role. */
const REFERENCES = {
  signatures: "SELECT digital_signature_path AS path FROM public.voter_status WHERE digital_signature_path IS NOT NULL",
  media: "SELECT storage_path AS path FROM public.candidate_media",
  branding: "SELECT storage_path AS path FROM public.branding_files",
};

/** @param {import("./db.mjs").Adapter} db @returns {Promise<Record<string, string[]>>} the object paths the database points at, by role */
export async function referencedObjects(db) {
  /** @type {Record<string, string[]>} */
  const out = {};
  for (const [role, sql] of Object.entries(REFERENCES)) out[role] = (await db.query(`${sql} ORDER BY 1`)).map((r) => String(r.path));
  return out;
}

/**
 * The referenced paths that are not among the objects, by role; a role with none is left out.
 * @param {Record<string, string[]>} referenced @param {{ role: string, path: string }[]} objects
 * @returns {Record<string, string[]>}
 */
export function missingObjects(referenced, objects) {
  const have = new Set(objects.map((o) => `${o.role}\0${o.path}`));
  return Object.fromEntries(
    Object.entries(referenced)
      .map(([role, paths]) => /** @type {const} */ ([role, [...new Set(paths)].filter((p) => !have.has(`${role}\0${p}`))]))
      .filter(([, paths]) => paths.length > 0),
  );
}

/** "3 (a, b, c)", at most five named. @param {string[]} paths */
export const somePaths = (paths) => `${paths.length} (${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ", ..." : ""})`;
