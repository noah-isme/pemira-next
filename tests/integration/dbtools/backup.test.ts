/**
 * db:backup:remote and db:restore:local (plan step 36), rehearsed on Docker Postgres and the storage stand-in: a seeded
 * database with votes and Storage objects is backed up, restored and compared row by row and byte by byte; a damaged
 * archive and a wrong key are refused; no plaintext and no password is left behind, also after Ctrl-C; unsealed ballots
 * are refused; files missing from Storage are reported. Docker leg only.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { backupRemote, readRecipients } from "../../../scripts/db/backup-remote.mjs";
import { makeBackupKey } from "../../../scripts/db/backup-key.mjs";
import { startDockerPostgres, TARGET_PG_IMAGE } from "../../../scripts/db/docker-pg.mjs";
import { migrationsDir, openPg, projectRoot, rolesFile, type Adapter } from "../../../scripts/db/lib/db.mjs";
import { migrate } from "../../../scripts/db/lib/migrate.mjs";
import { startDump } from "../../../scripts/db/lib/pg-dump.mjs";
import { resolveRemoteDatabase } from "../../../scripts/db/lib/remote-env.mjs";
import { bucketSpecs } from "../../../scripts/db/lib/storage-admin.mjs";
import { restoreLocal } from "../../../scripts/db/restore-local.mjs";
import { dockerServerUrl, testDb } from "../support/db";
import { loadTargetSeed } from "../support/seed";
import { startStorageStub } from "../support/storage-stub";

const BUCKETS = {
  SUPABASE_MEDIA_BUCKET: "pemira-media",
  SUPABASE_BRANDING_BUCKET: "pemira-branding",
  SUPABASE_SIGNATURE_BUCKET: "pemira-signatures",
  SUPABASE_IMPORT_BUCKET: "pemira-imports",
};
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const CSV = Buffer.from("nim,name\n2000000001,Nama Rahasia Dalam Berkas\n");
/** bucket, path, content type, content. A nested folder, and one larger than a single age block. */
const OBJECTS: [string, string, string, Buffer][] = [
  ["pemira-signatures", "1/1/signature.png", "image/png", PNG],
  ["pemira-imports", "rolls/2026/roll.csv", "text/csv", CSV],
  ["pemira-media", "candidates/1/photo.png", "image/png", Buffer.concat([PNG, randomBytes(300_000)])],
  ["pemira-branding", "logo.png", "image/png", PNG],
];

/** ":" and "\" must be escaped in the pgpass file; the rest must survive the URL. */
const PASSWORD = `bk:p@ss\\w d-${randomBytes(8).toString("hex")}`;
const ROLE = `backup_test_${randomBytes(4).toString("hex")}`;

describe.runIf(dockerServerUrl())("backup and restore, rehearsed on Docker", () => {
  let work: string;
  let tmp: string;
  let db: Adapter;
  let url: string;
  let stub: { url: string; stop: () => void };
  let key: { file: string; pub: string; recipient: string };
  let archive: string;
  const oldTmp = process.env.TMPDIR;
  const oldPath = process.env.PATH;
  /** The names of the containers that commands of this file started: others may run the same commands on this machine. */
  let started: string;
  /** While this file exists, the next `docker rm` dies of SIGINT, as one that a second Ctrl-C catches while it starts. */
  let killNextRm: string;

  const env = () => ({ DATABASE_URL: url, SUPABASE_URL: stub.url, SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY!, ...BUCKETS });
  const connection = () => resolveRemoteDatabase({ rehearse: true, env: env() }).session;
  const cli = (args: string[]) => {
    const r = spawnSync(process.execPath, args, { cwd: projectRoot, encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: tmp, ...env() } as unknown as NodeJS.ProcessEnv });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  const docker = (...args: string[]) => spawnSync("docker", args, { encoding: "utf8" }).stdout;
  const made = () => (fs.existsSync(started) ? fs.readFileSync(started, "utf8").split("\n").filter(Boolean) : []);
  /** Those of `names` whose container is still there. */
  const still = (names: string[]) => {
    const all = docker("ps", "-a", "--format", "{{.Names}}").split("\n");
    return names.filter((n) => all.includes(n));
  };
  const dumpContainers = () => still(made().filter((n) => n.startsWith("pemira-next-dump-"))).join(" ");
  const containerIn = (log: string[]) => /as (pemira-next-restore-\w+)/.exec(log.join("\n"))?.[1];
  const exists = (name: string) => docker("ps", "-a", "--filter", `name=${name}`, "--format", "{{.Names}}").trim() !== "";

  /** Every row of every table of public, as the database itself writes it. */
  async function contents(connectionString: string) {
    const c = await openPg(connectionString);
    try {
      await c.exec("SET TimeZone = 'UTC'");
      const select = async (sql: string) => (await c.query(sql)) as unknown as Record<string, string>[];
      const tables = await select("SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
      const out: Record<string, string[]> = {};
      for (const { t } of tables) out[t] = (await select(`SELECT to_jsonb(x)::text AS r FROM public."${t}" x ORDER BY 1`)).map((r) => r.r);
      return out;
    } finally {
      await c.close();
    }
  }

  beforeAll(async () => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), "pemira-backup-test-"));
    tmp = path.join(work, "tmp");
    fs.mkdirSync(tmp);
    // What this process puts into its temporary directory (restoreLocal) is checked, so give it one of its own.
    process.env.TMPDIR = tmp;
    // A `docker` in front of the real one that writes down every --name, then becomes it.
    started = path.join(work, "containers.txt");
    const real = spawnSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).stdout.trim();
    const bin = path.join(work, "bin");
    fs.mkdirSync(bin);
    killNextRm = path.join(work, "kill-next-rm");
    fs.writeFileSync(path.join(bin, "docker"), `#!/bin/sh\nif [ "$1" = rm ] && rm '${killNextRm}' 2>/dev/null; then kill -INT $$; fi\np=\nfor a in "$@"; do [ "$p" = --name ] && echo "$a" >> '${started}'; p=$a; done\nexec '${real}' "$@"\n`, { mode: 0o755 });
    process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
    stub = await startStorageStub();
    await loadTargetSeed();
    db = await openPg(testDb().url);
    await db.exec(`CREATE ROLE ${ROLE} LOGIN SUPERUSER PASSWORD '${PASSWORD}'`);
    await db.exec("UPDATE voter_status SET digital_signature_path = '1/1/signature.png' WHERE election_id = 1 AND voter_id = 1");
    const u = new URL(testDb().url);
    u.username = ROLE;
    u.password = encodeURIComponent(PASSWORD);
    url = u.toString();
    for (const [bucket, name, type, body] of OBJECTS) {
      const res = await fetch(`${stub.url}/storage/v1/object/${bucket}/${name}`, { method: "POST", headers: { apikey: process.env.SUPABASE_SECRET_KEY!, "content-type": type }, body: new Uint8Array(body) });
      expect(res.status).toBe(200);
    }
    key = await makeBackupKey(path.join(work, "key.txt"));
  });
  afterAll(async () => {
    if (oldTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = oldTmp;
    process.env.PATH = oldPath;
    stub?.stop();
    await db?.exec(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => {});
    await db?.close();
    if (work) fs.rmSync(work, { recursive: true, force: true });
  });

  test("the command writes one encrypted archive and leaves nothing else, also no password in its output", () => {
    expect(fs.statSync(key.file).mode & 0o777).toBe(0o600);
    const out = path.join(work, "backup");
    const r = cli(["scripts/db/backup-remote.mjs", "--rehearse-local", "--out", out, "--recipient-file", key.pub, "--include-unsealed-ballot-order"]);
    expect(r.out).toContain("written:");
    expect(r.status).toBe(0);
    expect(r.out).not.toContain(PASSWORD);
    expect(r.out).not.toContain(process.env.SUPABASE_SECRET_KEY);
    const files = fs.readdirSync(out);
    expect(files).toEqual([expect.stringMatching(/^pemira-backup-\d{8}T\d{6}Z\.tar\.age$/)]);
    archive = path.join(out, files[0]);
    expect(fs.statSync(out).mode & 0o777).toBe(0o700);
    expect(fs.statSync(archive).mode & 0o777).toBe(0o600);
    const bytes = fs.readFileSync(archive);
    expect(bytes.subarray(0, 21).toString()).toBe("age-encryption.org/v1");
    // Long enough not to turn up by chance in the ciphertext (three letters do, now and then).
    for (const plain of ["PGDMP", "manifest.json", "Nama Rahasia", "2000000001", PNG.subarray(0, 16)]) expect(bytes.includes(plain), String(plain)).toBe(false);
    expect(fs.readdirSync(tmp)).toEqual([]);
    expect(dumpContainers()).toBe("");
  });

  test("the restore has the same rows in every table and the same objects", async () => {
    const source = await contents(testDb().url);
    expect(source.votes.length).toBeGreaterThan(0);
    const log: string[] = [];
    let seen = false;
    const out = path.join(work, "compared");
    const r = await restoreLocal({
      archive,
      identityFile: key.file,
      out,
      say: (m) => log.push(m),
      onRestored: async ({ url: restored, folder, manifest }) => {
        seen = true;
        expect(await contents(restored)).toEqual(source);
        for (const [bucket, name, , body] of OBJECTS) expect(fs.readFileSync(path.join(folder!, "buckets", bucket, name)).equals(body), name).toBe(true);
        expect(fs.statSync(folder!).mode & 0o777).toBe(0o700);
        expect(manifest.objects).toHaveLength(OBJECTS.length);
        expect(manifest.buckets.signatures).toEqual({ name: "pemira-signatures", objects: 1 });
        expect(manifest.missingObjects).toEqual({});
        expect(manifest.unsealedBallots).toBe(true);
        expect(manifest.migrations.map((m) => m.filename)).toContain("0001_init.sql");
        expect(manifest.tables["public.votes"].rows).toBe(source.votes.length);
      },
    });
    expect(r.problems).toEqual([]);
    expect(seen).toBe(true);
    expect(log.join("\n")).toContain("unsealed ballots");
    expect(exists(containerIn(log)!)).toBe(false);
  });

  test("without --out no object is written to disk", async () => {
    let seen = false;
    const r = await restoreLocal({
      archive,
      identityFile: key.file,
      say: () => {},
      onRestored: async ({ folder }) => {
        seen = true;
        expect(folder).toBeNull();
        expect(fs.readdirSync(tmp)).toEqual([]);
      },
    });
    expect(r.problems).toEqual([]);
    expect(r.folder).toBeNull();
    expect(seen).toBe(true);
  });

  test("the restore command verifies, and keeps the files only where --out asks", () => {
    const plain = cli(["scripts/db/restore-local.mjs", "--archive", archive, "--identity", key.file]);
    expect(plain.out).toContain("VERIFIED");
    expect(plain.status).toBe(0);
    expect(fs.readdirSync(tmp)).toEqual([]);

    const out = path.join(work, "restored");
    const kept = cli(["scripts/db/restore-local.mjs", "--archive", archive, "--identity", key.file, "--out", out]);
    expect(kept.status).toBe(0);
    expect(fs.readdirSync(out)).toEqual(["buckets"]);
    expect(fs.readFileSync(path.join(out, "buckets", "pemira-imports", "rolls/2026/roll.csv")).equals(CSV)).toBe(true);
  });

  test("a damaged or cut-off archive is refused and nothing stays", async () => {
    const good = fs.readFileSync(archive);
    const flipped = Buffer.from(good);
    flipped[Math.floor(good.length * 0.7)] ^= 1;
    const cases = { flipped, cut: good.subarray(0, good.length - 1000), header: good.subarray(0, 40), extended: Buffer.concat([good, Buffer.from("x")]) };
    for (const [name, bytes] of Object.entries(cases)) {
      const file = path.join(work, `${name}.age`);
      fs.writeFileSync(file, bytes);
      const log: string[] = [];
      const out = path.join(work, `out-${name}`);
      await expect(restoreLocal({ archive: file, identityFile: key.file, out, say: (m) => log.push(m) }), name).rejects.toThrow(/wrong key, or the file is damaged|archive/);
      expect(fs.existsSync(out), name).toBe(false);
      expect(fs.readdirSync(tmp), name).toEqual([]);
      const container = containerIn(log);
      if (container) expect(exists(container), name).toBe(false);
    }
  });

  test("a wrong key is refused before anything is made", async () => {
    const other = await makeBackupKey(path.join(work, "other.txt"));
    const log: string[] = [];
    await expect(restoreLocal({ archive, identityFile: other.file, say: (m) => log.push(m) })).rejects.toThrow(/wrong key/);
    expect(log).toEqual([]);
    expect(fs.readdirSync(tmp)).toEqual([]);
    const r = cli(["scripts/db/restore-local.mjs", "--archive", archive, "--identity", other.file]);
    expect(r.status).toBe(2);
    expect(r.out).toContain("wrong key");
  });

  test("the password is not in the process list or the container's settings, and Docker keeps no log", async () => {
    const holder = await openPg(testDb().url);
    await db.exec("BEGIN ISOLATION LEVEL REPEATABLE READ");
    const [{ snapshot }] = await db.query("SELECT pg_export_snapshot() AS snapshot");
    // pg_dump waits for this lock, so its container can be looked at while it runs.
    await holder.exec("BEGIN; LOCK TABLE votes IN ACCESS EXCLUSIVE MODE");
    const dump = startDump(connection(), { image: TARGET_PG_IMAGE, snapshot: String(snapshot), hostNetwork: true });
    try {
      let size = 0;
      const read = (async () => {
        for await (const part of dump.parts) size += part.length;
      })();
      let inspected = "";
      for (let i = 0; i < 100 && !inspected.includes('"Running": true'); i++) {
        await new Promise((r) => setTimeout(r, 200));
        inspected = docker("inspect", dump.name);
      }
      const processes = spawnSync("ps", ["-eww", "-o", "args="], { encoding: "utf8" }).stdout;
      expect(processes).toContain(dump.name);
      const secret = PASSWORD.split("-")[1];
      expect(processes).not.toContain(secret);
      expect(inspected).not.toContain(secret);
      const [info] = JSON.parse(inspected);
      expect(info.HostConfig.LogConfig.Type).toBe("none");
      expect(info.HostConfig.ReadonlyRootfs).toBe(true);
      await holder.exec("ROLLBACK");
      await read;
      expect(size).toBeGreaterThan(1000);
    } finally {
      dump.stop();
      await holder.close();
      await db.exec("ROLLBACK");
    }
  });

  // A server of its own: it gets TLS and a supabase_admin role, and other test files share the usual one.
  test("over verified TLS, from a database holding what Supabase adds: only the given CA and host, and it restores", async () => {
    const server = await startDockerPostgres();
    try {
      // A certificate that names 127.0.0.1 only, and an unrelated one.
      const make = (name: string) => `openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=${name} -addext subjectAltName=IP:127.0.0.1 -keyout ${name}.key -out ${name}.crt`;
      const setup = `cd /var/lib/postgresql/data && ${make("server")} && ${make("other")}`;
      expect(spawnSync("docker", ["exec", "-u", "postgres", server.name, "sh", "-c", setup]).status).toBe(0);
      const c = await openPg(server.url);
      for (const sql of ["ALTER SYSTEM SET ssl = on", "ALTER SYSTEM SET ssl_cert_file = 'server.crt'", "ALTER SYSTEM SET ssl_key_file = 'server.key'", "SELECT pg_reload_conf()"]) await c.exec(sql);
      await new Promise((r) => setTimeout(r, 500));
      const cert = (name: string) => docker("exec", server.name, "cat", `/var/lib/postgresql/data/${name}.crt`);
      let snapshot = "";
      const dumped = async (host: string, ca: string) => {
        const dump = startDump(
          { host, port: Number(new URL(server.url).port), user: "postgres", password: "localdev", database: "pemira", ssl: { ca, rejectUnauthorized: true } },
          { image: TARGET_PG_IMAGE, snapshot, hostNetwork: true },
        );
        let size = 0;
        for await (const part of dump.parts) size += part.length;
        return size;
      };

      // As on a project: the app's schema, and a role of the platform that holds default privileges in public.
      await migrate(c as unknown as Adapter, { migrationsDir, rolesFile, applyLocalRoles: true });
      await c.exec("CREATE ROLE supabase_admin NOLOGIN");
      await c.exec("ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON TABLES TO anon");
      const tls = { host: "127.0.0.1", port: Number(new URL(server.url).port), user: "postgres", password: "localdev", database: "pemira", ssl: { ca: cert("server"), rejectUnauthorized: true as const } };
      const { file } = await run({ db: c as unknown as Adapter, connection: tls }, path.join(work, "tls"));
      expect((await restoreLocal({ archive: file, identityFile: key.file, say: () => {} })).problems).toEqual([]);

      await c.exec("BEGIN ISOLATION LEVEL REPEATABLE READ");
      [{ snapshot }] = (await c.query("SELECT pg_export_snapshot() AS snapshot")) as unknown as { snapshot: string }[];
      // The host name and the certificate, both ways wrong.
      expect(await dumped("127.0.0.1", cert("server"))).toBeGreaterThan(0);
      await expect(dumped("127.0.0.1", cert("other"))).rejects.toThrow(/certificate verify failed/);
      await expect(dumped("localhost", cert("server"))).rejects.toThrow(/does not match host name/);
      await c.close();
    } finally {
      server.stop();
    }
  });

  const run = (over: Partial<Parameters<typeof backupRemote>[0]>, out: string) =>
    backupRemote({
      db, connection: connection(), rehearse: true, source: "test", storage: { url: stub.url, key: process.env.SUPABASE_SECRET_KEY! },
      buckets: bucketSpecs(env()), recipients: [key.recipient], out, say: () => {}, includeUnsealedBallotOrder: true, ...over,
    });

  test("a failure after the dump or in pg_dump removes the directory", async () => {
    // Passes everything to the stand-in except the download of the second bucket's object.
    const proxy = http.createServer((req, res) => {
      if (req.url!.includes("/object/authenticated/pemira-imports/")) return void res.writeHead(500).end("{}");
      const forward = http.request(`${stub.url}${req.url}`, { method: req.method, headers: req.headers }, (up) => {
        res.writeHead(up.statusCode!, up.headers);
        up.pipe(res);
      });
      req.pipe(forward);
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    try {
      const out = path.join(work, "failed-storage");
      await expect(run({ storage: { url: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, key: process.env.SUPABASE_SECRET_KEY! } }, out)).rejects.toThrow(/downloading from bucket pemira-imports failed: 500/);
      expect(fs.existsSync(out)).toBe(false);
    } finally {
      proxy.close();
    }
    const out = path.join(work, "failed-dump");
    await expect(run({ connection: { ...connection(), password: "not-the-password" } }, out)).rejects.toThrow(/pg_dump failed/);
    expect(fs.existsSync(out)).toBe(false);
    expect(dumpContainers()).toBe("");
    expect((await db.query("SELECT 1 AS one"))[0].one).toBe(1);
  });

  test("refusals: a place inside the project or already there, a private key, the foreign bucket, no CA file", async () => {
    await expect(run({}, path.join(projectRoot, "backup-here"))).rejects.toThrow(/outside the project/);
    await expect(run({}, path.join(projectRoot, "..", "backup-here"))).rejects.toThrow(/outside the project/);
    await expect(run({}, work)).rejects.toThrow(/already exists/);
    await expect(run({ buckets: [{ role: "media", name: "pemira" }] }, path.join(work, "x"))).rejects.toThrow(/not the app's/);
    await expect(run({ rehearse: false }, path.join(work, "x"))).rejects.toThrow(/SUPABASE_DB_CA_FILE/);
    await expect(run({ buckets: [{ role: "media", name: "no-such-bucket" }] }, path.join(work, "x"))).rejects.toThrow(/reading bucket no-such-bucket/);
    expect(() => readRecipients(key.file)).toThrow(/PRIVATE key/);
    expect(fs.existsSync(path.join(work, "x"))).toBe(false);
    expect(fs.existsSync(path.join(projectRoot, "backup-here"))).toBe(false);
  });

  /** Without its own variables pnpm may take the installed packages for outdated (GitHub Actions) and reinstall them first. */
  const PNPM = ["-s", "--config.verify-deps-before-run=false"];
  const alive = (group: number) => {
    try {
      return process.kill(-group, 0);
    } catch {
      return false;
    }
  };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /**
   * Runs the command as a person does, through pnpm, in a process group of its own; at `moment` sends that group SIGINT
   * twice, as two presses of Ctrl-C, and waits until every process of the group has gone.
   */
  async function interrupt(args: string[], moment: (output: string) => boolean, over: Record<string, string> = {}) {
    const before = made().length;
    const child = spawn("pnpm", [...PNPM, ...args], { cwd: projectRoot, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: tmp, ...env(), ...over } as unknown as NodeJS.ProcessEnv });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    let ended = false;
    child.on("exit", () => (ended = true));
    const group = child.pid!;
    try {
      for (let i = 0; !moment(output); i++) {
        if (ended || i > 3000) throw new Error(`the moment never came:\n${output}`);
        await sleep(20);
      }
      fs.writeFileSync(killNextRm, "");
      process.kill(-group, "SIGINT");
      await sleep(40);
      if (alive(group)) process.kill(-group, "SIGINT");
      for (let i = 0; alive(group); i++) {
        if (i > 1500) throw new Error(`still running after two interrupts:\n${output}`);
        await sleep(20);
      }
    } finally {
      if (alive(group)) process.kill(-group, "SIGKILL");
    }
    expect(still(made().slice(before)), output).toEqual([]);
    expect(fs.readdirSync(tmp).filter((f) => f.startsWith("pemira-")), output).toEqual([]);
    return output;
  }

  /** True once a container that the next command starts is there. */
  const fresh = (prefix: string) => {
    const before = made().length;
    return () => still(made().slice(before).filter((n) => n.startsWith(prefix))).length > 0;
  };

  test("two Ctrl-C at any moment of a restore leave no container and no file", async () => {
    const run = (out: string, moment: (o: string) => boolean, more: string[] = []) =>
      interrupt(["db:restore:local", "--archive", archive, "--identity", key.file, "--out", out, ...more], moment);
    const there = () => fresh("pemira-next-restore-");
    const moments: [string, (out: string) => (o: string) => boolean, string[]?][] = [
      ["the folder is made", (out) => () => fs.existsSync(out)],
      ["the container exists", () => there()],
      ["the server is starting", () => {
        const exists = there();
        let since = 0;
        return () => (since ||= exists() ? Date.now() : 0) > 0 && Date.now() - since > 600;
      }],
      ["the data is being restored", () => (o) => o.includes(" as pemira-next-restore-")],
      ["the data is being restored, with --keep-db", () => (o) => o.includes(" as pemira-next-restore-"), ["--keep-db"]],
    ];
    for (const [i, [name, moment, more]] of moments.entries()) {
      const out = path.join(work, `interrupted-${i}`);
      const before = made().length;
      const output = await run(out, moment(out), more);
      if (i > 0) expect(made().length, name).toBeGreaterThan(before); // there was a container to leave behind
      expect(fs.existsSync(killNextRm), name).toBe(false); // and its first removal was killed
      expect(output, name).not.toContain("VERIFIED");
      expect(fs.existsSync(out), name).toBe(false);
    }
  }, 180_000);

  test("a database container that dies during a restore: the command fails and leaves no decrypted file", async () => {
    const out = path.join(work, "container-died");
    const child = spawn("pnpm", [...PNPM, "db:restore:local", "--archive", archive, "--identity", key.file, "--out", out], { cwd: projectRoot, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: tmp, ...env() } as unknown as NodeJS.ProcessEnv });
    let output = "";
    let killed = "";
    const read = (d: Buffer) => {
      output += d;
      const name = / as (pemira-next-restore-[0-9a-f]+)/.exec(output)?.[1];
      if (name && !killed) spawnSync("docker", ["kill", (killed = name)], { stdio: "ignore" });
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    const code = await new Promise((r) => child.on("exit", r));
    expect(killed, output).not.toBe("");
    expect(code, output).not.toBe(0);
    expect(output).not.toContain("VERIFIED");
    expect(output).not.toContain("Unhandled 'error' event");
    expect(fs.existsSync(out), output).toBe(false);
  }, 60_000);

  test("two Ctrl-C at any moment of a backup leave no container, no directory and no partial file", async () => {
    // Storage that never answers a download, so that the command cannot finish before it is interrupted.
    let downloads = 0;
    const proxy = http.createServer((req, res) => {
      if (req.url!.includes("/object/authenticated/")) return void downloads++;
      const forward = http.request(`${stub.url}${req.url}`, { method: req.method, headers: req.headers }, (up) => {
        res.writeHead(up.statusCode!, up.headers);
        up.pipe(res);
      });
      req.pipe(forward);
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    try {
      const slow = { SUPABASE_URL: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}` };
      const partial = (out: string) => fs.existsSync(out) && fs.readdirSync(out).some((f) => f.endsWith(".partial"));
      const moments: [string, (out: string) => () => boolean][] = [
        ["the directory is made", (out) => () => fs.existsSync(out)],
        ["the dump container exists", () => fresh("pemira-next-dump-")],
        ["the archive is being written", (out) => () => partial(out)],
        ["an object is being downloaded", () => {
          const seen = downloads;
          return () => downloads > seen;
        }],
      ];
      for (const [i, [name, moment]] of moments.entries()) {
        const out = path.join(work, `stopped-${i}`);
        const output = await interrupt(["db:backup:remote", "--rehearse-local", "--include-unsealed-ballot-order", "--out", out, "--recipient-file", key.pub], moment(out), slow);
        expect(output, name).not.toContain("written:");
        expect(fs.existsSync(out), name).toBe(false);
      }
    } finally {
      proxy.closeAllConnections();
      proxy.close();
    }
  }, 180_000);

  test("files the database points at that Storage lacks are reported by the backup and by the restore", async () => {
    const [{ id: candidate }] = await db.query("SELECT id FROM candidates WHERE election_id = 1 ORDER BY id LIMIT 1");
    const added = "00000000-0000-4000-8000-0000000000";
    await db.exec(`INSERT INTO candidate_media (id, candidate_id, slot, file_name, content_type, size_bytes, storage_path)
      VALUES ('${added}01', ${candidate}, 'poster', 'p.png', 'image/png', 1, 'candidates/1/gone.png'),
             ('${added}02', ${candidate}, 'profile', 'f.png', 'image/png', 1, 'candidates/1/photo.png')`);
    await db.exec(`INSERT INTO branding_files (id, election_id, slot, content_type, size_bytes, storage_path) VALUES ('${added}03', 1, 'secondary', 'image/png', 1, 'gone-logo.png')`);
    await db.exec("UPDATE voter_status SET digital_signature_path = '1/gone-signature.png' WHERE election_id = 1 AND voter_id = 2");
    try {
      const out = path.join(work, "incomplete");
      const r = cli(["scripts/db/backup-remote.mjs", "--rehearse-local", "--include-unsealed-ballot-order", "--out", out, "--recipient-file", key.pub]);
      expect(r.status, r.out).toBe(1);
      for (const line of ["bucket pemira-signatures: files the database points at are NOT in Storage: 1 (1/gone-signature.png)", "1 (candidates/1/gone.png)", "1 (gone-logo.png)", "INCOMPLETE", "while the backup ran"]) {
        expect(r.out).toContain(line);
      }
      const [file] = fs.readdirSync(out);
      expect(file).toMatch(/\.tar\.age$/);

      const restored = path.join(work, "incomplete-restored");
      const log: string[] = [];
      let manifestCounts: Record<string, number> = {};
      const result = await restoreLocal({ archive: path.join(out, file), identityFile: key.file, out: restored, say: (m) => log.push(m) });
      manifestCounts = result.manifest.missingObjects;
      expect(manifestCounts).toEqual({ signatures: 1, media: 1, branding: 1 });
      expect(result.problems).toHaveLength(3);
      expect(log.filter((l) => l.startsWith("PROBLEM:"))).toHaveLength(3);
      expect(log.join("\n")).not.toContain("VERIFIED");
      // What there is stays where it was asked for.
      expect(fs.existsSync(path.join(restored, "buckets", "pemira-signatures", "1/1/signature.png"))).toBe(true);
      const again = cli(["scripts/db/restore-local.mjs", "--archive", path.join(out, file), "--identity", key.file]);
      expect(again.status).toBe(1);
      expect(again.out).toContain("PROBLEM: bucket pemira-signatures");
      expect(again.out).not.toContain("VERIFIED");
    } finally {
      await db.exec(`DELETE FROM candidate_media WHERE id::text LIKE '${added}%'`);
      await db.exec(`DELETE FROM branding_files WHERE id::text LIKE '${added}%'`);
      await db.exec("UPDATE voter_status SET digital_signature_path = NULL WHERE election_id = 1 AND voter_id = 2");
    }
  });

  // Last: it seals the seed's election.
  test("an election with votes and no seal is refused, unless the flag says to keep the ballot order", async () => {
    const out = path.join(work, "unsealed");
    const args = ["scripts/db/backup-remote.mjs", "--rehearse-local", "--out", out, "--recipient-file", key.pub];
    const refused = cli(args);
    expect(refused.status, refused.out).toBe(3);
    expect(refused.out).toMatch(/REFUSED: election \d+ .*order in which the ballots arrived.*--include-unsealed-ballot-order/);
    expect(fs.existsSync(out)).toBe(false);
    expect(dumpContainers()).toBe("");

    await db.exec("UPDATE elections SET status = 'VOTING_CLOSED', sealed_at = now() WHERE id IN (SELECT election_id FROM votes)");
    const sealed = cli(args);
    expect(sealed.status, sealed.out).toBe(0);
    expect(sealed.out).not.toContain("WARNING");
  });
});
