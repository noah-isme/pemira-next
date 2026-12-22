#!/usr/bin/env node
// pnpm storage:provision:remote [--apply [--update]] [--rehearse-local]     WRITES with --apply; else read-only
//
// Creates the buckets of db/storage/buckets.json in the Supabase project (names from SUPABASE_*_BUCKET, key from
// SUPABASE_SECRET_KEY). An existing bucket with other settings is reported, and changed only with --update.
// Never deletes a bucket or an object. Exit 0: every bucket is as configured. 1: something is missing or differs.
import { runRemoteCommand } from "./lib/remote-cli.mjs";
import { RemoteConfigError, resolveKey, resolveRemoteApi } from "./lib/remote-env.mjs";
import { bucketSpecs, provisionBuckets } from "./lib/storage-admin.mjs";

await runRemoteCommand("storage:provision:remote", { flags: ["apply", "update"] }, async ({ opts, env, rehearse, say }) => {
  if (opts.update && !opts.apply) throw new RemoteConfigError("--update needs --apply");
  const target = { url: resolveRemoteApi({ rehearse, env }).url, key: resolveKey(env, "SUPABASE_SECRET_KEY", rehearse) };
  const ok = await provisionBuckets(target, bucketSpecs(env), { apply: opts.apply === true, update: opts.update === true, say });
  return ok ? 0 : 1;
});
