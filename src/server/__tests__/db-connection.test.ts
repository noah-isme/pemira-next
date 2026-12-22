// @vitest-environment node
/**
 * TLS of the app's pool (src/server/db-connection.ts, plan step 18), proven by handshakes: the real pool connects to a
 * local server that speaks PostgreSQL's TLS negotiation. Name resolution is redirected to it, so the pool sees a Supabase
 * host name, and the embedded CA is replaced by a test CA where the chain is to be right.
 */
import { execFileSync } from "node:child_process";
import dns from "node:dns";
import fs from "node:fs";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { databaseConnection } from "../db-connection";
import { SUPABASE_CA } from "../supabase-ca";

const HOST = "aws-0-test-region-1.pooler.supabase.com";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pemira-tls-"));
const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
const read = (f: string) => fs.readFileSync(path.join(dir, f), "utf8");

/** A CA and a certificate for `names`, signed by it. */
function issue(ca: string, name: string, names: string) {
  if (!fs.existsSync(path.join(dir, `${ca}.crt`))) {
    openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${ca}.key`, "-out", `${ca}.crt`, "-days", "2", "-subj", `/CN=${ca}`);
  }
  openssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${name}`);
  fs.writeFileSync(path.join(dir, `${name}.ext`), `subjectAltName=${names}\n`);
  openssl("x509", "-req", "-in", `${name}.csr`, "-CA", `${ca}.crt`, "-CAkey", `${ca}.key`, "-CAcreateserial", "-days", "2", "-extfile", `${name}.ext`, "-out", `${name}.crt`);
}

const message = (type: string, body: Buffer) => {
  const head = Buffer.alloc(5);
  head.write(type);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const GREETING = Buffer.concat([message("R", Buffer.alloc(4)), message("Z", Buffer.from("I"))]); // authentication ok, ready

/** Answers SSLRequest with a TLS handshake. `startups` holds what clients sent after it: nothing, if they refused. */
async function serve(cert: string) {
  const startups: string[] = [];
  let plaintext = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("data", (first) => {
      if (first.length !== 8 || first.readInt32BE(4) !== 80877103) {
        plaintext++;
        socket.destroy();
        return;
      }
      const secure = new tls.TLSSocket(socket, { isServer: true, cert: read(`${cert}.crt`), key: read(`${cert}.key`) });
      secure.on("error", () => {});
      secure.once("data", (d) => {
        startups.push(d.toString("latin1"));
        secure.write(GREETING);
      });
      socket.write("S");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as AddressInfo).port,
    startups,
    plaintext: () => plaintext,
    close: () => new Promise<void>((r) => (sockets.forEach((s) => s.destroy()), server.close(() => r()))),
  };
}
type Server = Awaited<ReturnType<typeof serve>>;

let right: Server;
let otherName: Server;
let otherCa: Server;

beforeAll(async () => {
  issue("test-ca", "right", "DNS:*.pooler.supabase.com");
  issue("test-ca", "other-name", "DNS:db.example.com");
  issue("rogue-ca", "rogue", "DNS:*.pooler.supabase.com");
  [right, otherName, otherCa] = await Promise.all([serve("right"), serve("other-name"), serve("rogue")]);
});
afterAll(async () => {
  await Promise.all([right, otherName, otherCa].map((s) => s?.close()));
  fs.rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.doUnmock("../supabase-ca");
});

/** Opens one connection with the app's own pool. `ca`: what stands in for the embedded CA; null leaves the real one. */
async function connect(server: Server, { ca, query = "?sslmode=verify-full", host = HOST }: { ca: string | null; query?: string; host?: string }) {
  vi.resetModules();
  if (ca) vi.doMock("../supabase-ca", () => ({ SUPABASE_CA: ca }));
  else vi.doUnmock("../supabase-ca");
  vi.spyOn(dns, "lookup").mockImplementation(((_host: string, options: unknown, done: unknown) => {
    const callback = (typeof options === "function" ? options : done) as (e: null, address: unknown, family?: number) => void;
    if ((options as { all?: boolean }).all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
    else callback(null, "127.0.0.1", 4);
  }) as typeof dns.lookup);
  for (const [k, v] of Object.entries({
    DATABASE_URL: `postgres://postgres.abcdefghijklmnopqrst:p%40ss@${host}:${server.port}/postgres${query}`,
    JWT_SECRET: "x".repeat(32), ACCOUNT_CODE_PEPPER: "y".repeat(32), APP_ORIGINS: "https://p.example",
    SUPABASE_URL: "http://127.0.0.1:9", SUPABASE_SECRET_KEY: "x", SUPABASE_MEDIA_BUCKET: "m", SUPABASE_BRANDING_BUCKET: "b", SUPABASE_SIGNATURE_BUCKET: "s", SUPABASE_IMPORT_BUCKET: "i",
  })) vi.stubEnv(k, v);
  const KEY = Symbol.for("pemira.db.pool");
  const g = globalThis as Record<symbol, unknown>;
  const { getPool } = await import("../db");
  try {
    const client = await getPool().connect();
    const encrypted = (client as unknown as { connection: { stream: tls.TLSSocket } }).connection.stream;
    const seen = { authorized: encrypted.authorized, server: encrypted.getPeerCertificate().subject.CN };
    client.release(true);
    return seen;
  } finally {
    if (g[KEY]) await getPool().end();
    delete g[KEY];
  }
}

describe("a remote host: the server is verified against the embedded CA and by name", () => {
  test("the right chain and name connect, with the startup message sent inside TLS", async () => {
    const before = right.startups.length;
    expect(await connect(right, { ca: read("test-ca.crt") })).toEqual({ authorized: true, server: "right" });
    expect(right.startups.length).toBe(before + 1);
    expect(right.startups.at(-1)).toContain("postgres.abcdefghijklmnopqrst");
  });

  test("a wrong host name is refused before anything is sent", async () => {
    await expect(connect(otherName, { ca: read("test-ca.crt") })).rejects.toMatchObject({ code: "ERR_TLS_CERT_ALTNAME_INVALID" });
    expect(otherName.startups).toEqual([]);
  });

  test("a chain of another CA is refused, also by the embedded CA itself", async () => {
    await expect(connect(otherCa, { ca: read("test-ca.crt") })).rejects.toThrow(/certificate|issuer/i);
    await expect(connect(right, { ca: null })).rejects.toThrow(/certificate|issuer/i);
    expect(otherCa.startups).toEqual([]);
  });

  test.each([["", "no sslmode"], ["?sslmode=require", "a weaker sslmode"], ["?sslmode=verify-full&sslrootcert=/nonexistent", "a CA file"], ["?pgbouncer=true", "other parameters"]])("%s (%s) changes nothing", async (query) => {
    expect(await connect(right, { ca: read("test-ca.crt"), query })).toMatchObject({ authorized: true });
    await expect(connect(otherCa, { ca: read("test-ca.crt"), query })).rejects.toThrow(/certificate|issuer/i);
    expect(right.plaintext()).toBe(0);
  });

  test("a mistyped host that resolves somewhere is refused by the handshake, nothing sent", async () => {
    const before = right.startups.length;
    await expect(connect(right, { ca: read("test-ca.crt"), host: "aws-0-test-region-1.pooler.supabase.con" })).rejects.toMatchObject({ code: "ERR_TLS_CERT_ALTNAME_INVALID" });
    expect(right.startups.length).toBe(before);
    expect(right.plaintext()).toBe(0);
  });

  test("NODE_TLS_REJECT_UNAUTHORIZED=0 does not switch the verification off", async () => {
    vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
    await expect(connect(otherCa, { ca: read("test-ca.crt") })).rejects.toThrow(/certificate|issuer/i);
  });
});

describe("databaseConnection", () => {
  test("the embedded CA is the committed certificate", () => {
    expect(SUPABASE_CA).toBe(fs.readFileSync(path.resolve(__dirname, "../../../db/certs/supabase-prod-ca-2021.crt"), "utf8"));
  });

  test("a remote URL is taken apart, its string never handed to node-postgres", () => {
    expect(databaseConnection(`postgresql://postgres.ref:p%40s%2Fs@${HOST}:6543/postgres?sslmode=verify-full`)).toEqual({
      host: HOST, port: 6543, user: "postgres.ref", password: "p@s/s", database: "postgres", ssl: { ca: SUPABASE_CA, rejectUnauthorized: true },
    });
    for (const h of ["db.abcdefghijklmnopqrst.supabase.co", HOST.toUpperCase(), `${HOST}.`]) expect(databaseConnection(`postgres://u:p@${h}/postgres`)).toHaveProperty("ssl.rejectUnauthorized", true);
  });

  test("what would weaken or redirect the connection is refused, naming no value", () => {
    for (const q of ["sslmode=no-verify", "sslmode=disable", "sslmode=verify-full&sslmode=disable", "host=evil.example", "user=x", "options=-csearch_path%3Dx", "uselibpqcompat=true", "ssl=0", "port=1"]) {
      let error = "";
      try {
        databaseConnection(`postgres://postgres.ref:secretpw@${HOST}:6543/postgres?${q}`);
      } catch (e) {
        error = String(e);
      }
      expect(error, q).toMatch(/^DatabaseUrlError: DATABASE_URL /);
      for (const v of ["secretpw", "evil.example", HOST]) expect(error).not.toContain(v);
    }
    // The other way round: a local URL that a parameter points at Supabase.
    expect(() => databaseConnection(`postgres://u:p@127.0.0.1/db?host=${HOST}`)).toThrow(/not allowed/);
    expect(() => databaseConnection(`postgres://u:p a@${HOST}:x/db`)).toThrow(/not a valid URL/);
  });

  test("a disguised or mistyped host never gets a connection without TLS", () => {
    const encoded = HOST.replace(".com", "%2Ecom");
    for (const url of [
      `postgres://u:pw@/postgres?host=${encoded}`, // no host, an encoded parameter
      `postgres://u:pw@/postgres?h%6Fst=${HOST}`,
      `postgres://u:pw@${encoded}/postgres`,
      `postgres://u:pw@${HOST.replace("supabase.", "supabase\u3002")}:6543/postgres`, // name resolution reads U+3002 as a dot
      `postgres://u:pw@localhost,${HOST}/postgres`,
      "postgres://u:pw@[2406:da18::1]:5432/postgres",
    ]) {
      expect(() => databaseConnection(url), url).toThrow(/^DATABASE_URL /);
    }
    for (const host of ["aws-0-test-region-1.pooler.supabase.con", "supabase.com.example.org", "203.0.113.7", "localhost.example.org", "127.0.0.1.example.org", "db"]) {
      expect(databaseConnection(`postgres://u:pw@${host}:6543/postgres`), host).toMatchObject({ host, ssl: { ca: SUPABASE_CA, rejectUnauthorized: true } });
      expect(databaseConnection(`postgres://u:pw@${host}:6543/postgres`)).not.toHaveProperty("connectionString");
      expect(() => databaseConnection(`postgres://u:pw@${host}/postgres?sslmode=disable`), host).toThrow(/without verified TLS/);
    }
  });

  test("a local host keeps its connection string and gets no TLS from here, unless PGHOST names a remote one", () => {
    for (const url of ["postgres://postgres:postgres@127.0.0.1:54331/postgres?sslmode=disable", "postgres://u:p@localhost/db", "postgres://u:p@[::1]:5432/db", "postgres://u:p@/db", "postgres://u:p@/db?host=/var/run/postgresql", "postgres://u:p@%2Fvar%2Frun%2Fpostgresql/db"]) {
      vi.stubEnv("PGHOST", undefined);
      expect(databaseConnection(url), url).toEqual({ connectionString: url });
      vi.stubEnv("PGHOST", HOST);
      expect(() => databaseConnection(url), url).toThrow(/^DATABASE_URL /);
    }
  });
});
