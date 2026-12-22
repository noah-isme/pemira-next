#!/usr/bin/env node
// pnpm access:check:remote [--storage-probe [--browser]] [--rehearse-local]
// WRITE REQUESTS that change nothing (one DELETE per table that matches no row; the catalog part is read-only);
// WRITES with --storage-probe.
//
// The access half of plan step 12's acceptance:
//   - no API role holds a privilege on anything in schema public (catalog);
//   - a request with the publishable key can neither read nor write any table of public (Data API);
//   - --storage-probe: an object in a private bucket cannot be fetched without a key or with the publishable key,
//     the bucket limits hold, and a signed upload with the app's origin works. Uploads small objects under
//     pemira-probe/ and removes them. --browser repeats the signed upload from Chromium on the first APP_ORIGINS
//     entry (needs `pnpm exec playwright install chromium` once).
// Exit 0: every check passed. 1: a check failed.
import { apiRolePrivileges, checkDataApi, publicTables } from "./lib/api-access.mjs";
import { openRemote, readOnly, RefusedError, runRemoteCommand } from "./lib/remote-cli.mjs";
import { RemoteConfigError, requireVar, resolveKey, resolveRemoteApi, resolveRemoteDatabase } from "./lib/remote-env.mjs";
import { bucketSpecs, openBrowserOn, probePrivateBuckets } from "./lib/storage-admin.mjs";

await runRemoteCommand("access:check:remote", { flags: ["storage-probe", "browser"] }, async ({ opts, env, rehearse, say }) => {
  if (opts.browser && !opts["storage-probe"]) throw new RemoteConfigError("--browser needs --storage-probe");
  const { url } = resolveRemoteApi({ rehearse, env });
  const publishableKey = resolveKey(env, "SUPABASE_PUBLISHABLE_KEY", rehearse);
  let failed = 0;
  /** @type {import("./lib/api-access.mjs").Check} */
  const check = (name, ok, detail = "") => {
    if (!ok) failed++;
    say(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
  };

  const db = await openRemote(resolveRemoteDatabase({ rehearse, env }).session);
  let tables;
  try {
    tables = await readOnly(db, async () => {
      const held = await apiRolePrivileges(db);
      check("anon, authenticated and service_role hold no privilege in public", held.length === 0, held.join("; "));
      return publicTables(db);
    });
  } finally {
    await db.close();
  }
  if (tables.length === 0) throw new RefusedError("schema public has no table yet; apply the migrations first");
  await checkDataApi({ url, key: publishableKey, tables, check });

  if (opts["storage-probe"]) {
    const origin = new URL(requireVar(env, "APP_ORIGINS").split(",")[0].trim()).origin;
    const target = { url, key: resolveKey(env, "SUPABASE_SECRET_KEY", rehearse) };
    const browser = opts.browser ? await openBrowserOn(origin) : null;
    try {
      await probePrivateBuckets(target, bucketSpecs(env), { publishableKey, origin, check, browserPut: browser?.put });
    } finally {
      await browser?.close();
    }
  } else say("private buckets not probed; add --storage-probe (writes and removes small objects)");
  say(failed === 0 ? "every check passed" : `${failed} check(s) FAILED`);
  return failed === 0 ? 0 : 1;
});
