import "server-only";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { getServerEnv } from "@/env/server";
import { DEFAULT_SCRYPT_PARAMS, hashConcurrency, hashPassword } from "../auth/password";
import { withTx } from "../db";
import { MIN_BEARER_SECRET } from "../http/bearer";
import { ApiError, conflict, notFound } from "../http/errors";
import { runPoolerCases } from "./pooler-cases";
import { createRedactor, describeError } from "./redact.mjs";
import { readVotingState, votingRefusals } from "./voting-rules.mjs";

/**
 * POST /api/preview/checks (plan step 18): what can only be measured inside a deployed function, namely the pooler cases
 * over the app's own pool and the cost of a password hash.
 */

/**
 * The secret callers must send (`route()` compares it, 401), or 404 unless this is a preview deployment with one set. That
 * is decided before anything else is looked at. Reads process.env itself: a preview is recognised even if the rest of the
 * environment is broken.
 */
export function previewCheckSecret(): string {
  const secret = process.env.PREVIEW_CHECK_SECRET ?? "";
  if (process.env.VERCEL_ENV !== "preview" || secret.length < MIN_BEARER_SECRET) throw notFound();
  return secret;
}

/** An error as one line without connection values, quoted identifiers or values, or a stack. */
function describer(): (e: unknown) => string {
  const env = getServerEnv();
  const secrets = [env.DATABASE_URL, env.JWT_SECRET, env.ACCOUNT_CODE_PEPPER, env.ACCOUNT_CODE_PEPPER_PREVIOUS, env.CRON_SECRET, env.PREVIEW_CHECK_SECRET, env.SUPABASE_URL, env.SUPABASE_SECRET_KEY];
  try {
    const u = new URL(env.DATABASE_URL);
    for (const part of [u.hostname, u.username, u.password]) secrets.push(part, decodeURIComponent(part));
  } catch {
    /* the raw value is masked */
  }
  const redact = createRedactor(secrets);
  return (e) => describeError(e, redact).split("\n")[0].replace(/"[^"]*"?|'[^']*'/g, "[redacted]").slice(0, 300);
}

/** The refusal of db:reset:remote and test:pooler. If the state cannot be read, nothing runs either. */
async function assertNoVoting(describe: (e: unknown) => string): Promise<void> {
  let refusals: string[];
  try {
    refusals = await withTx(async (tx) => votingRefusals(await readVotingState({ query: async (sql, params) => (await tx.query(sql, params)).rows })), { readOnly: true });
  } catch (e) {
    throw new ApiError(503, "DATABASE_CHECK_FAILED", describe(e));
  }
  if (refusals.length > 0) throw conflict("VOTING_PRESENT", "Pemeriksaan ditolak: ada suara tersimpan atau pemungutan suara sedang dibuka.");
}

const SINGLE_HASHES = 5;
const PARALLEL_HASHES = 4;
const round = (ms: number) => Math.round(ms * 10) / 10;

async function timed(fn: () => Promise<unknown>) {
  const cpu = process.cpuUsage();
  const t0 = performance.now();
  await fn();
  const wallMs = round(performance.now() - t0);
  const used = process.cpuUsage(cpu); // the whole process, thread pool included
  return { wallMs, cpuMs: round((used.user + used.system) / 1000) };
}

/** Threads libuv really started: UV_THREADPOOL_SIZE counts only if it was set before the first use. Null: not visible here. */
function threadPoolThreads(): number | null {
  try {
    const names = fs.readdirSync("/proc/self/task").map((id) => fs.readFileSync(`/proc/self/task/${id}/comm`, "utf8").trim());
    return names.filter((n) => n === "libuv-worker").length || null;
  } catch {
    return null;
  }
}

/** With the app's own settings and its limit of derivations at once. */
export async function measureHashing() {
  const hash = () => hashPassword(randomBytes(12).toString("base64url"));
  await hash(); // warm-up, which also starts the thread pool
  const single = [];
  for (let i = 0; i < SINGLE_HASHES; i++) single.push(await timed(hash));
  const parallel = await timed(() => Promise.all(Array.from({ length: PARALLEL_HASHES }, hash)));
  return {
    params: DEFAULT_SCRYPT_PARAMS,
    single,
    parallel: { hashes: PARALLEL_HASHES, atOnce: hashConcurrency(), ...parallel },
    threadPool: { UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE ?? null, threads: threadPoolThreads() },
  };
}

export async function runPreviewChecks() {
  const describe = describer();
  await assertNoVoting(describe);
  const pooler = (await runPoolerCases(describe)).map((r) => (r.ok ? { name: r.name, ok: r.ok, ms: r.ms } : { name: r.name, ok: r.ok, ms: r.ms, error: r.error }));
  const hashing = await measureHashing();
  return {
    ok: pooler.every((r) => r.ok),
    region: process.env.VERCEL_REGION ?? null,
    node: process.version,
    cpus: os.availableParallelism(),
    pooler,
    hashing,
  };
}
