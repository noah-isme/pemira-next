// @vitest-environment node
import { describe, expect, test } from "vitest";
import { assertLocalDatabase, collectDatabaseHosts, isLocalHost, NonLocalDatabaseError } from "./local-hosts.mjs";
import { resolveTestDatabase } from "./test-db.mjs";
import { reset } from "../reset.mjs";
import { seed } from "../seed.mjs";

const REMOTE = "aws-0-ap-southeast-1.pooler.example.com";
const noEnv = {};

describe("local-host allowlist", () => {
  test.each(["localhost", "127.0.0.1", "127.1.2.3", "::1", "/var/run/postgresql", ""])("%s is local", (h) => {
    expect(isLocalHost(h)).toBe(true);
  });
  test.each(["db.example.com", "10.0.0.5", "192.168.1.7", "0.0.0.0", "127.0.0.1.example.com", "localhost.example.com", "postgres"])(
    "%s is not local",
    (h) => expect(isLocalHost(h)).toBe(false),
  );

  test("accepts local URLs, multi-host lists of local hosts and IPv6 loopback", () => {
    expect(() => assertLocalDatabase({ url: "postgres://u:p@127.0.0.1:5432/db", env: noEnv })).not.toThrow();
    expect(() => assertLocalDatabase({ url: "postgresql://u:p@localhost:5432,127.0.0.1:5433/db", env: noEnv })).not.toThrow();
    expect(() => assertLocalDatabase({ url: "postgres://u:p@[::1]:5432/db", env: noEnv })).not.toThrow();
    expect(() => assertLocalDatabase({ url: "postgres:///db?host=/var/run/postgresql", env: noEnv })).not.toThrow();
    expect(() => assertLocalDatabase({ url: "host=localhost dbname=x", env: noEnv })).not.toThrow();
  });

  test("refuses a remote host given by URL", () => {
    expect(() => assertLocalDatabase({ url: `postgres://u:secretpw@${REMOTE}:6543/postgres`, env: noEnv })).toThrow(NonLocalDatabaseError);
    expect(() => assertLocalDatabase({ url: `postgres://u:p@localhost:5432,${REMOTE}:5432/db`, env: noEnv })).toThrow(/URL -> "aws-0/);
  });

  test("refuses a remote host given by PGHOST (and PGHOSTADDR), even when the URL names a local host", () => {
    expect(() => assertLocalDatabase({ url: null, env: { PGHOST: REMOTE } })).toThrow(/PGHOST -> /);
    expect(() => assertLocalDatabase({ url: "postgres://u:p@127.0.0.1/db", env: { PGHOST: REMOTE } })).toThrow(NonLocalDatabaseError);
    expect(() => assertLocalDatabase({ url: null, env: { PGHOSTADDR: "10.1.2.3" } })).toThrow(/PGHOSTADDR/);
  });

  test("refuses a remote host given by a host= parameter (URL query and keyword/value form)", () => {
    expect(() => assertLocalDatabase({ url: `postgres://u:p@127.0.0.1:5432/db?host=${REMOTE}`, env: noEnv })).toThrow(/host= parameter/);
    expect(() => assertLocalDatabase({ url: `postgres:///db?hostaddr=10.0.0.1`, env: noEnv })).toThrow(/hostaddr= parameter/);
    expect(() => assertLocalDatabase({ url: `host=${REMOTE} port=5432 dbname=postgres`, env: noEnv })).toThrow(/host= parameter/);
    expect(() => assertLocalDatabase({ url: `host='${REMOTE}' dbname=x`, env: noEnv })).toThrow(NonLocalDatabaseError);
  });

  test("the message names the source and host but never the password", () => {
    try {
      assertLocalDatabase({ url: `postgres://user:supersecret@${REMOTE}:6543/postgres`, env: noEnv });
      expect.unreachable();
    } catch (e) {
      expect(String(e)).not.toContain("supersecret");
      expect(String(e)).toContain(REMOTE);
    }
  });

  test("non-postgres schemes are refused", () => {
    expect(() => assertLocalDatabase({ url: "mysql://root@127.0.0.1/x", env: noEnv })).toThrow(/URL scheme/);
  });

  test("collects every source", () => {
    expect(collectDatabaseHosts({ url: "postgres://a@h1,h2/x?host=h3", env: { PGHOST: "h4" } }).map((r) => r.host)).toEqual(["h1", "h2", "h3", "h4"]);
  });
});

// One test per form for each guarded entry point. Nothing connects: the guard runs first.
const forms: [string, Record<string, string>][] = [
  ["URL", { DATABASE_URL: `postgres://u:p@${REMOTE}:6543/postgres` }],
  ["PGHOST", { PGHOST: REMOTE }],
  ["host= parameter", { DATABASE_URL: `postgres://u:p@127.0.0.1:5432/pemira?host=${REMOTE}` }],
];

describe.each(forms)("refusal by %s", (_form, env) => {
  test("db:reset refuses", async () => {
    await expect(reset({}, env)).rejects.toBeInstanceOf(NonLocalDatabaseError);
  });
  test("db:seed refuses", async () => {
    await expect(seed({}, env)).rejects.toBeInstanceOf(NonLocalDatabaseError);
  });
  test("the integration test setup refuses", () => {
    const testEnv = { PEMIRA_TEST_DB: "docker", PEMIRA_TEST_DATABASE_URL: env.DATABASE_URL ?? "postgres://u:p@127.0.0.1:5432/x", ...(env.PGHOST ? { PGHOST: env.PGHOST } : {}) };
    expect(() => resolveTestDatabase(testEnv)).toThrow(NonLocalDatabaseError);
  });
});

test("the PGlite test setup also refuses a remote PGHOST in the environment", () => {
  expect(() => resolveTestDatabase({ PGHOST: REMOTE })).toThrow(NonLocalDatabaseError);
  expect(resolveTestDatabase({})).toEqual({ engine: "pglite" });
});
