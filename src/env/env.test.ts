import { describe, expect, test } from "vitest";
import { EnvError, parseClientEnv, parseServerEnv } from "./schema";

const valid = {
  DATABASE_URL: "postgresql://u:p@host:6543/db",
  JWT_SECRET: "x".repeat(32),
  ACCOUNT_CODE_PEPPER: "p".repeat(32),
  APP_ORIGINS: "https://pemira.example.test, http://127.0.0.1:3000",
  SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_SECRET_KEY: "sb_secret_x",
  SUPABASE_MEDIA_BUCKET: "media",
  SUPABASE_BRANDING_BUCKET: "branding",
  SUPABASE_SIGNATURE_BUCKET: "signatures",
  SUPABASE_IMPORT_BUCKET: "imports",
};

describe("server env", () => {
  test("accepts valid env; defaults follow the plan (pool 3, pepper key id k1)", () => {
    const env = parseServerEnv(valid);
    expect(env.DB_POOL_MAX).toBe(3);
    expect(env.DB_QUERY_TIMEOUT_MS).toBe(15_000);
    expect(env.DB_ACQUIRE_TIMEOUT_MS).toBe(3_000);
    expect(env.ACCOUNT_CODE_PEPPER_ID).toBe("k1");
    expect(env.APP_ORIGINS).toEqual(["https://pemira.example.test", "http://127.0.0.1:3000"]);
    expect(env.CRON_SECRET).toBeUndefined();
  });

  test("empty values (an .env.example copied as is) count as unset for optional variables", () => {
    const env = parseServerEnv({ ...valid, DB_POOL_MAX: "", CRON_SECRET: "", ACCOUNT_CODE_PEPPER_ID: "" });
    expect(env.DB_POOL_MAX).toBe(3);
    expect(env.CRON_SECRET).toBeUndefined();
    expect(env.ACCOUNT_CODE_PEPPER_ID).toBe("k1");
  });

  test("missing required env throws a clear message naming the variables", () => {
    expect(() => parseServerEnv({})).toThrow(EnvError);
    expect(() => parseServerEnv({})).toThrow(/Invalid server environment variables/);
    expect(() => parseServerEnv({})).toThrow(/DATABASE_URL: DATABASE_URL is required but missing/);
    for (const name of ["JWT_SECRET", "ACCOUNT_CODE_PEPPER", "APP_ORIGINS", "SUPABASE_SIGNATURE_BUCKET", "SUPABASE_IMPORT_BUCKET"]) {
      expect(() => parseServerEnv({})).toThrow(new RegExp(name));
    }
  });

  test("rejects short secrets and a non-postgres URL", () => {
    expect(() => parseServerEnv({ ...valid, JWT_SECRET: "short" })).toThrow(/at least 32/);
    expect(() => parseServerEnv({ ...valid, ACCOUNT_CODE_PEPPER: "short" })).toThrow(/ACCOUNT_CODE_PEPPER must be at least 32/);
    expect(() => parseServerEnv({ ...valid, CRON_SECRET: "short" })).toThrow(/CRON_SECRET must be at least 16/);
    expect(() => parseServerEnv({ ...valid, DATABASE_URL: "http://x" })).toThrow(/postgres/);
  });

  test("APP_ORIGINS entries must be bare origins", () => {
    expect(() => parseServerEnv({ ...valid, APP_ORIGINS: "https://a.test/path" })).toThrow(/without path/);
    expect(() => parseServerEnv({ ...valid, APP_ORIGINS: "not a url" })).toThrow(/is not a URL/);
    expect(() => parseServerEnv({ ...valid, APP_ORIGINS: " , " })).toThrow(/at least one origin/);
    expect(parseServerEnv({ ...valid, APP_ORIGINS: "https://a.test/" }).APP_ORIGINS).toEqual(["https://a.test"]);
  });

  test("a previous pepper needs its own key id, and both are set together", () => {
    expect(() => parseServerEnv({ ...valid, ACCOUNT_CODE_PEPPER_PREVIOUS: "q".repeat(32) })).toThrow(/set together/);
    expect(() => parseServerEnv({ ...valid, ACCOUNT_CODE_PEPPER_PREVIOUS: "q".repeat(32), ACCOUNT_CODE_PEPPER_PREVIOUS_ID: "k1" })).toThrow(/different from ACCOUNT_CODE_PEPPER_ID/);
    expect(() => parseServerEnv({ ...valid, ACCOUNT_CODE_PEPPER_PREVIOUS: "p".repeat(32), ACCOUNT_CODE_PEPPER_PREVIOUS_ID: "k0" })).toThrow(/must differ/);
    expect(() => parseServerEnv({ ...valid, ACCOUNT_CODE_PEPPER_ID: "bad id!" })).toThrow(/1 to 16 characters/);
    const env = parseServerEnv({ ...valid, ACCOUNT_CODE_PEPPER_ID: "k2", ACCOUNT_CODE_PEPPER_PREVIOUS: "q".repeat(32), ACCOUNT_CODE_PEPPER_PREVIOUS_ID: "k1" });
    expect(env.ACCOUNT_CODE_PEPPER_PREVIOUS_ID).toBe("k1");
  });
});

describe("server env: throttle and hashing (plan step 14)", () => {
  test("defaults: pair 5/900 s, identifier 30/86400 s, IP 20/min, hashing cap 30/min, 2 hashes at once", () => {
    const env = parseServerEnv(valid);
    expect([env.AUTH_PAIR_LIMIT, env.AUTH_PAIR_WINDOW_SECONDS, env.AUTH_IDENTIFIER_LIMIT, env.AUTH_IDENTIFIER_WINDOW_SECONDS]).toEqual([5, 900, 30, 86_400]);
    expect([env.AUTH_IP_LIMIT_PER_MINUTE, env.AUTH_HASH_CAP_PER_MINUTE, env.PASSWORD_HASH_CONCURRENCY]).toEqual([20, 30, 2]);
    expect(env.UV_THREADPOOL_SIZE).toBeUndefined();
  });
  test("start-up is refused when the per-IP limit is not lower than the global hashing cap", () => {
    expect(() => parseServerEnv({ ...valid, AUTH_IP_LIMIT_PER_MINUTE: "30" })).toThrow(/AUTH_IP_LIMIT_PER_MINUTE \(30\) must be lower than AUTH_HASH_CAP_PER_MINUTE \(30\)/);
    expect(() => parseServerEnv({ ...valid, AUTH_IP_LIMIT_PER_MINUTE: "50", AUTH_HASH_CAP_PER_MINUTE: "40" })).toThrow(EnvError);
    expect(parseServerEnv({ ...valid, AUTH_IP_LIMIT_PER_MINUTE: "39", AUTH_HASH_CAP_PER_MINUTE: "40" }).AUTH_IP_LIMIT_PER_MINUTE).toBe(39);
  });
  test("the pair limit must be stricter than the identifier limit; hashing must leave thread-pool threads", () => {
    expect(() => parseServerEnv({ ...valid, AUTH_PAIR_LIMIT: "30" })).toThrow(/AUTH_PAIR_LIMIT \(30\) must be lower than AUTH_IDENTIFIER_LIMIT/);
    expect(() => parseServerEnv({ ...valid, PASSWORD_HASH_CONCURRENCY: "4" })).toThrow(/lower than UV_THREADPOOL_SIZE \(4\)/);
    expect(parseServerEnv({ ...valid, PASSWORD_HASH_CONCURRENCY: "4", UV_THREADPOOL_SIZE: "6" }).PASSWORD_HASH_CONCURRENCY).toBe(4);
  });
});

describe("client env", () => {
  test("missing NEXT_PUBLIC_ELECTION_ID throws a clear message", () => {
    expect(() => parseClientEnv({})).toThrow(/NEXT_PUBLIC_ELECTION_ID is required but missing/);
  });
  test("accepts valid", () => {
    expect(parseClientEnv({ NEXT_PUBLIC_ELECTION_ID: "e1" }).NEXT_PUBLIC_ELECTION_ID).toBe("e1");
  });
});

test("PREVIEW_CHECK_SECRET is optional and at least 32 characters", () => {
  expect(parseServerEnv({ ...valid, PREVIEW_CHECK_SECRET: "" }).PREVIEW_CHECK_SECRET).toBeUndefined();
  expect(() => parseServerEnv({ ...valid, PREVIEW_CHECK_SECRET: "x".repeat(31) })).toThrow(/PREVIEW_CHECK_SECRET must be at least 32/);
});
