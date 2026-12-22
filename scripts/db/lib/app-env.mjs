// Lets a *:remote command use the app's own data access (src/server/db.ts) on the database it has resolved.

const LIMITS = ["DB_POOL_MAX", "DB_QUERY_TIMEOUT_MS", "DB_ACQUIRE_TIMEOUT_MS"];

/**
 * Call before the first query. src/server/db.ts reads the app's validated environment, of which only the database
 * settings matter here; the other required variables get placeholders, so none of their real values is needed or loaded.
 * @param {import("./remote-env.mjs").RemoteDatabase} remote
 * @param {import("./remote-env.mjs").Env} env as returned by loadRemoteEnv
 */
export function pointAppAt(remote, env) {
  Object.assign(process.env, {
    DATABASE_URL: remote.appUrl,
    JWT_SECRET: "x".repeat(32),
    ACCOUNT_CODE_PEPPER: "y".repeat(32),
    APP_ORIGINS: "http://127.0.0.1",
    SUPABASE_URL: "http://127.0.0.1",
    SUPABASE_SECRET_KEY: "unused",
    SUPABASE_MEDIA_BUCKET: "unused",
    SUPABASE_BRANDING_BUCKET: "unused",
    SUPABASE_SIGNATURE_BUCKET: "unused",
    SUPABASE_IMPORT_BUCKET: "unused",
  });
  for (const k of LIMITS) if (env[k]) process.env[k] = env[k];
}
