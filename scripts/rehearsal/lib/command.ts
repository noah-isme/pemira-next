import { runRemoteCommand, RefusedError } from "../../db/lib/remote-cli.mjs";
import type { Env } from "../../db/lib/remote-env.mjs";
import { assertOnlyOurs, hasElection, storedReferences, withReader } from "./db";
import { readSecretFile } from "./files";
import { Wire } from "./http";
import { Metrics } from "./metrics";
import { lock, openPass, openRoot, type Pass } from "./state";
import { BEGAN_EMPTY, divide, manifestOf, record, StorageAdmin, unrecorded, type StoredObject } from "./storage";
import { checkTarget } from "./target";

export type Context = { opts: Record<string, string | boolean>; env: Env; rehearse: boolean; say: (m: string) => void; pass: Pass };
export type Online = Context & { origin: string; wire: Wire };

export const text = (opts: Context["opts"], name: string): string | undefined => (typeof opts[name] === "string" ? (opts[name] as string) : undefined);
export function wholeNumber(opts: Context["opts"], name: string, fallback: number, min: number, max: number): number {
  const v = text(opts, name);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!/^\d+$/.test(v) || n < min || n > max) throw new RefusedError(`--${name} must be a whole number from ${min} to ${max}`);
  return n;
}

/** A command on a prepared state directory: the frame of the *:remote commands, plus the state, its lock and the counters. */
export function command(name: string, options: { flags?: string[]; values?: string[] }, fn: (c: Context) => Promise<number>): Promise<void> {
  return runRemoteCommand(`rehearsal:${name}`, { flags: options.flags ?? [], values: ["state", ...(options.values ?? [])] }, async ({ opts, env, rehearse, say }) => {
    const state = text(opts, "state");
    if (!state) throw new RefusedError("name the state directory with --state <absolute path>");
    const root = openRoot(state, false);
    const unlock = lock(root);
    try {
      const pass = openPass(root);
      say(`${pass.dir.split("/").pop()}; used so far: ${pass.budget}`);
      try {
        return await fn({ opts, env, rehearse, say, pass });
      } finally {
        pass.budget.close();
        say(`used now: ${pass.budget}`);
        say(`${root} holds sessions and activation codes: delete it when the rehearsal is over`);
      }
    } finally {
      unlock();
    }
  });
}

/** Checks the target first, then opens the connection to it. */
export async function online(c: Context, fn: (o: Online) => Promise<number>): Promise<number> {
  const origin = checkTarget(text(c.opts, "target"), c.rehearse);
  const bypassFile = text(c.opts, "bypass-file");
  if (!c.rehearse && !bypassFile) throw new RefusedError("a preview is protected: --bypass-file <file with the protection bypass secret> is needed");
  const wire = new Wire(origin, bypassFile ? readSecretFile(bypassFile, "bypass-file") : null, c.pass.budget, new Metrics(c.pass.file("metrics.jsonl")), wholeNumber(c.opts, "concurrency", 100, 1, 400));
  try {
    c.say(`target: ${origin}`);
    return await fn({ ...c, origin, wire });
  } finally {
    wire.close();
  }
}

/** Nothing starts on a database or in buckets that hold anything else than what this pass has put there. */
export async function assertClean(c: Context): Promise<void> {
  const objects = await recordObjects(c);
  const { foreign } = divide(objects, manifestOf(c.pass.journal));
  if (foreign.length > 0) {
    throw new RefusedError(`the app's buckets hold ${foreign.length} object(s) this rehearsal did not write: ${foreign.slice(0, 10).map((o) => `${o.role}/${o.path}`).join(", ")}`);
  }
  if (objects.length === 0 && !c.pass.journal.has("election") && !c.pass.journal.has(BEGAN_EMPTY)) c.pass.journal.put(BEGAN_EMPTY, true);
}

/** Writes down every object of the rehearsal that the database names or, while its election is there, that the buckets hold. */
export async function recordObjects(c: Context): Promise<StoredObject[]> {
  const { journal, plan } = c.pass;
  const [known, isThere] = await withReader(c, async (db) => {
    await assertOnlyOurs(db, plan, journal);
    const id = journal.get<number>("election");
    return [await storedReferences(db), id !== undefined && (await hasElection(db, id, plan.slug))] as const;
  });
  for (const r of known) record(journal, { role: r.bucket, path: r.path });
  const objects = await new StorageAdmin(c).list();
  for (const o of unrecorded(objects, manifestOf(journal), journal.has(BEGAN_EMPTY), isThere)) record(journal, o);
  return objects;
}

/** Writes the objects down also when the work fails; its own error is the one that counts. */
export async function recordingObjects<T>(c: Context, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } finally {
    await recordObjects(c).catch((e: Error) => c.say(`the stored files could not be written down now (${e.message}); the next command does it, if the database is not emptied before`));
  }
}
