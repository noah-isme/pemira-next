// pnpm rehearsal:clean-storage --state <dir> [--rehearse-local] [--apply]
//
// Deletes the rehearsal's own objects from the app's four buckets: those in the manifest of a pass of this state
// directory whose names are also those of its election. Run it BEFORE the database is emptied: only then can files be
// recognised that an interrupted command did not write down. A dry run without --apply. If the buckets hold anything
// else, or the database anything the rehearsal did not make, nothing is deleted at all (exit 3). The bucket `pemira` is
// not the app's and is never named in a request.
import fs from "node:fs";
import path from "node:path";
import { RefusedError } from "../db/lib/remote-cli.mjs";
import { command, recordObjects } from "./lib/command";
import { Journal } from "./lib/state";
import { isOwn, manifestOf, StorageAdmin } from "./lib/storage";

command("clean-storage", { flags: ["apply"] }, async (c) => {
  const objects = await recordObjects(c); // refuses a database with other data
  const manifests = fs.readdirSync(c.pass.root).filter((d) => /^pass-\d+$/.test(d)).map((d) => manifestOf(d === path.basename(c.pass.dir) ? c.pass.journal : new Journal(path.join(c.pass.root, d, "journal.jsonl"))));
  const admin = new StorageAdmin(c);
  c.say(`buckets looked at: ${admin.buckets.map((b) => b.name).join(", ")}`);
  const foreign = objects.filter((o) => !manifests.some((m) => isOwn(o, m)));
  if (foreign.length > 0) {
    for (const o of foreign.slice(0, 50)) console.log(`  not the rehearsal's: ${o.role}/${o.path}`);
    throw new RefusedError(`${foreign.length} object(s) in the buckets are not the rehearsal's own; nothing was deleted. If the database was emptied first, files of an interrupted command may be among them`);
  }
  for (const b of admin.buckets) c.say(`${b.name}: ${objects.filter((o) => o.role === b.role).length} object(s) of the rehearsal`);
  if (objects.length === 0) return 0;
  if (c.opts.apply !== true) {
    c.say(`would delete ${objects.length} object(s). Add --apply to do it, BEFORE the database is emptied`);
    return 0;
  }
  let removed = 0;
  for (const m of manifests) removed += await admin.remove(objects.filter((o) => isOwn(o, m) && !manifests.slice(0, manifests.indexOf(m)).some((x) => isOwn(o, x))), m);
  const left = (await admin.list()).length;
  c.say(`deleted ${removed} object(s); ${left} left`);
  return left === 0 ? 0 : 1;
});
