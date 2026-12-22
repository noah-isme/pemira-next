import { z } from "zod";

const requiredString = (name: string) =>
  z.string({ error: `${name} is required but missing` }).min(1, `${name} must not be empty`);

/** Empty strings in .env files mean "not set" (an `.env.example` copied as is has `NAME=` lines). */
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), schema.optional());

/** Short key id carried as the prefix of every stored code digest (matches account_tokens_code_digest_format). */
const keyId = z.string().regex(/^[A-Za-z0-9_-]{1,16}$/, "must be 1 to 16 characters of A-Z, a-z, 0-9, _ or -");

/** `APP_ORIGINS`: comma-separated list of exact origins (scheme://host[:port]) allowed on non-GET handlers. */
const origins = requiredString("APP_ORIGINS").transform((raw, ctx) => {
  const out: string[] = [];
  for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    let u: URL;
    try {
      u = new URL(part);
    } catch {
      ctx.addIssue({ code: "custom", message: `APP_ORIGINS entry "${part}" is not a URL` });
      continue;
    }
    if (u.origin !== part.replace(/\/+$/, "") || !/^https?:$/.test(u.protocol)) {
      ctx.addIssue({ code: "custom", message: `APP_ORIGINS entry "${part}" must be an origin like https://host[:port], without path` });
      continue;
    }
    out.push(u.origin);
  }
  if (out.length === 0) ctx.addIssue({ code: "custom", message: "APP_ORIGINS must list at least one origin" });
  return out;
});

const intIn = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

export const serverEnvSchema = z
  .object({
    // ---- database (plan "Data access", "Hosting")
    DATABASE_URL: requiredString("DATABASE_URL").refine((v) => /^postgres(ql)?:\/\//.test(v), {
      message: "DATABASE_URL must be a postgres:// or postgresql:// URL (Supabase transaction pooler, port 6543)",
    }),
    /** Connections per function instance. Plan default 3 (Supabase Free: pool size 15 shared by all instances). */
    DB_POOL_MAX: optional(z.coerce.number().int().min(1).max(50)).transform((v) => v ?? 3),
    /** Client-side query timeout (pg `query_timeout`); the pooler does not carry `statement_timeout`. */
    DB_QUERY_TIMEOUT_MS: optional(intIn(100, 300_000)).transform((v) => v ?? 15_000),
    /** Total time allowed to obtain a pooled client, retries with backoff included; then 503 + Retry-After. */
    DB_ACQUIRE_TIMEOUT_MS: optional(intIn(50, 60_000)).transform((v) => v ?? 3_000),

    // ---- secrets
    JWT_SECRET: requiredString("JWT_SECRET").min(32, "JWT_SECRET must be at least 32 characters"),
    /** HMAC key for activation/reset code digests (plan "Activation and reset codes"). Never stored in the database. */
    ACCOUNT_CODE_PEPPER: requiredString("ACCOUNT_CODE_PEPPER").min(32, "ACCOUNT_CODE_PEPPER must be at least 32 characters"),
    ACCOUNT_CODE_PEPPER_ID: optional(keyId).transform((v) => v ?? "k1"),
    /** Previous pepper during a rotation: codes issued under it still verify; new codes use the current one. */
    ACCOUNT_CODE_PEPPER_PREVIOUS: optional(z.string().min(32, "ACCOUNT_CODE_PEPPER_PREVIOUS must be at least 32 characters")),
    ACCOUNT_CODE_PEPPER_PREVIOUS_ID: optional(keyId),
    /** Bearer secret Vercel Cron sends to the daily backstop route (step 23). Production only; unset = the route refuses. */
    CRON_SECRET: optional(z.string().min(16, "CRON_SECRET must be at least 16 characters")),
    /** Bearer secret of POST /api/preview/checks (step 18). Preview only; unset = the route does not exist. */
    PREVIEW_CHECK_SECRET: optional(z.string().min(32, "PREVIEW_CHECK_SECRET must be at least 32 characters")),

    // ---- origins
    APP_ORIGINS: origins,
    /** Set by Vercel. On a preview the deployment's own URLs are allowed origins too (src/server/http/origin.ts). */
    VERCEL_ENV: optional(z.string()),
    VERCEL_URL: optional(z.string()),
    VERCEL_BRANCH_URL: optional(z.string()),

    // ---- Supabase Storage (one mechanism for every file; plan C6)
    SUPABASE_URL: requiredString("SUPABASE_URL").pipe(z.url()),
    SUPABASE_SECRET_KEY: requiredString("SUPABASE_SECRET_KEY"),
    SUPABASE_MEDIA_BUCKET: requiredString("SUPABASE_MEDIA_BUCKET"),
    SUPABASE_BRANDING_BUCKET: requiredString("SUPABASE_BRANDING_BUCKET"),
    SUPABASE_SIGNATURE_BUCKET: requiredString("SUPABASE_SIGNATURE_BUCKET"),
    SUPABASE_IMPORT_BUCKET: requiredString("SUPABASE_IMPORT_BUCKET"),

    // ---- sign-in throttling and password hashing (plan "Rate limiting", "Password hashing"; docs/auth-hashing.md)
    /** Attempts per (identifier, IP address) and window: strict, so another address cannot lock the owner out. */
    AUTH_PAIR_LIMIT: optional(intIn(1, 1000)).transform((v) => v ?? 5),
    AUTH_PAIR_WINDOW_SECONDS: optional(intIn(60, 86_400)).transform((v) => v ?? 900),
    /** Attempts per identifier from all addresses and window: loose; once hit only an admin unlock clears it early. */
    AUTH_IDENTIFIER_LIMIT: optional(intIn(2, 100_000)).transform((v) => v ?? 30),
    AUTH_IDENTIFIER_WINDOW_SECONDS: optional(intIn(60, 7 * 86_400)).transform((v) => v ?? 86_400),
    /** Attempts per IP address and minute, all identifiers: generous (a campus shares addresses), below the global cap. */
    AUTH_IP_LIMIT_PER_MINUTE: optional(intIn(1, 100_000)).transform((v) => v ?? 20),
    /** Password hashes per minute, whole deployment, sized from the CPU budget; above it 503 + Retry-After. */
    AUTH_HASH_CAP_PER_MINUTE: optional(intIn(1, 100_000)).transform((v) => v ?? 30),
    /** scrypt derivations at once per process (src/server/auth/password.ts). */
    PASSWORD_HASH_CONCURRENCY: optional(intIn(1, 64)).transform((v) => v ?? 2),
    /** libuv thread pool size; read by Node at start, so it is set in the process environment (Vercel env). Default 4. */
    UV_THREADPOOL_SIZE: optional(intIn(2, 1024)),
  })
  .superRefine((env, ctx) => {
    const prev = env.ACCOUNT_CODE_PEPPER_PREVIOUS !== undefined;
    const prevId = env.ACCOUNT_CODE_PEPPER_PREVIOUS_ID !== undefined;
    if (prev !== prevId) {
      ctx.addIssue({
        code: "custom",
        path: [prev ? "ACCOUNT_CODE_PEPPER_PREVIOUS_ID" : "ACCOUNT_CODE_PEPPER_PREVIOUS"],
        message: "ACCOUNT_CODE_PEPPER_PREVIOUS and ACCOUNT_CODE_PEPPER_PREVIOUS_ID are set together or not at all",
      });
    }
    if (prevId && env.ACCOUNT_CODE_PEPPER_PREVIOUS_ID === env.ACCOUNT_CODE_PEPPER_ID) {
      ctx.addIssue({ code: "custom", path: ["ACCOUNT_CODE_PEPPER_PREVIOUS_ID"], message: "the previous pepper needs a key id different from ACCOUNT_CODE_PEPPER_ID" });
    }
    if (env.AUTH_IP_LIMIT_PER_MINUTE >= env.AUTH_HASH_CAP_PER_MINUTE) {
      ctx.addIssue({
        code: "custom",
        path: ["AUTH_IP_LIMIT_PER_MINUTE"],
        message: `AUTH_IP_LIMIT_PER_MINUTE (${env.AUTH_IP_LIMIT_PER_MINUTE}) must be lower than AUTH_HASH_CAP_PER_MINUTE (${env.AUTH_HASH_CAP_PER_MINUTE}), so one address cannot exhaust the global hashing cap`,
      });
    }
    if (env.AUTH_PAIR_LIMIT >= env.AUTH_IDENTIFIER_LIMIT) {
      ctx.addIssue({
        code: "custom",
        path: ["AUTH_PAIR_LIMIT"],
        message: `AUTH_PAIR_LIMIT (${env.AUTH_PAIR_LIMIT}) must be lower than AUTH_IDENTIFIER_LIMIT (${env.AUTH_IDENTIFIER_LIMIT}): the per-address limit is the strict one`,
      });
    }
    const threadPool = env.UV_THREADPOOL_SIZE ?? 4;
    if (env.PASSWORD_HASH_CONCURRENCY >= threadPool) {
      ctx.addIssue({
        code: "custom",
        path: ["PASSWORD_HASH_CONCURRENCY"],
        message: `PASSWORD_HASH_CONCURRENCY (${env.PASSWORD_HASH_CONCURRENCY}) must be lower than UV_THREADPOOL_SIZE (${threadPool}), so hashing leaves thread-pool threads for other requests`,
      });
    }
    if (prev && env.ACCOUNT_CODE_PEPPER_PREVIOUS === env.ACCOUNT_CODE_PEPPER) {
      ctx.addIssue({ code: "custom", path: ["ACCOUNT_CODE_PEPPER_PREVIOUS"], message: "the previous pepper must differ from ACCOUNT_CODE_PEPPER" });
    }
  });

export const clientEnvSchema = z.object({
  NEXT_PUBLIC_ELECTION_ID: requiredString("NEXT_PUBLIC_ELECTION_ID"),
  NEXT_PUBLIC_FALLBACK_VOTING_START: z.string().optional(),
});

export type ServerEnv = z.infer<typeof serverEnvSchema>;
export type ClientEnv = z.infer<typeof clientEnvSchema>;

export class EnvError extends Error {
  constructor(scope: "server" | "client", issues: z.core.$ZodIssue[]) {
    const lines = issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`);
    super(`Invalid ${scope} environment variables:\n${lines.join("\n")}\nSee .env.example.`);
    this.name = "EnvError";
  }
}

export function parseServerEnv(source: Record<string, string | undefined>): ServerEnv {
  const r = serverEnvSchema.safeParse(source);
  if (!r.success) throw new EnvError("server", r.error.issues);
  return r.data;
}

export function parseClientEnv(source: Record<string, string | undefined>): ClientEnv {
  const r = clientEnvSchema.safeParse(source);
  if (!r.success) throw new EnvError("client", r.error.issues);
  return r.data;
}
