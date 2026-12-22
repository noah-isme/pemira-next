import "server-only";
import { getServerEnv } from "@/env/server";
import { writeAudit } from "./audit";
import { pruneThrottle } from "./auth/throttle";
import { now } from "./clock";
import { query } from "./db";
import { hasBearer } from "./http/bearer";
import { unauthorized } from "./http/errors";
import { sealDueElections } from "./results/seal";
import { storage, type StorageClient } from "./storage";

/** The daily job (plan "Hosting"): a backstop only. Its queries also keep the Supabase project from being paused. */

/** Without a configured secret every call is refused. */
export function assertCronSecret(req: Request): void {
  const secret = getServerEnv().CRON_SECRET;
  if (!secret || !hasBearer(req, secret)) throw unauthorized();
}

/** An upload nobody committed is kept this long: longer than its signed URL and any sitting at the import page. */
export const ABANDONED_AFTER_MS = 24 * 3_600_000;
const REMOVE_AT_ONCE = 100;

/** Deletes roll uploads (`elections/<id>/<uuid>.csv`, src/server/roll/import.ts) left behind. Returns how many. */
export async function removeAbandonedUploads(client: StorageClient = storage()): Promise<number> {
  const before = now().getTime() - ABANDONED_AFTER_MS;
  const old: string[] = [];
  for (const folder of await client.list("imports", "elections")) {
    for (const file of await client.list("imports", `elections/${folder.name}`)) {
      if (file.createdAt && file.createdAt.getTime() < before) old.push(`elections/${folder.name}/${file.name}`);
    }
  }
  let removed = 0;
  for (let i = 0; i < old.length; i += REMOVE_AT_ONCE) removed += (await client.remove("imports", old.slice(i, i + REMOVE_AT_ONCE))).length;
  return removed;
}

/** Runs every task, whatever the others did, and leaves one audit row per run. */
export async function runDailyTasks() {
  let ok = true;
  const attempt = async <T>(name: string, task: () => Promise<T>): Promise<T | null> => {
    try {
      return await task();
    } catch (e) {
      ok = false;
      console.error(`[cron] ${name}: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  };
  const seal = await attempt("seal", sealDueElections);
  if (seal && seal.failed.length > 0) ok = false;
  const tasks = {
    seal,
    // After the seals. The VACUUM after a seal may have been skipped; this one waits for its lock, or fails visibly.
    votes_vacuumed: (await attempt("vacuum votes", () => query("VACUUM votes"))) !== null,
    uploads_removed: await attempt("abandoned uploads", () => removeAbandonedUploads()),
    throttle_rows_removed: await attempt("throttle", () => pruneThrottle()),
  };
  await attempt("audit row", () => writeAudit(null, { action: "cron.daily", entityType: "cron", metadata: { ok, ...tasks } }));
  return { ok, tasks };
}
