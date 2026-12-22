/**
 * pnpm db:seed-admin:remote (plan step 18), run as a person would run it, with --rehearse-local, against Docker Postgres.
 * Needs PEMIRA_TEST_DATABASE_URL (Docker leg); skipped otherwise.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { openPg, projectRoot, rolesFile, type Adapter } from "../../../scripts/db/lib/db.mjs";
import { createScratchDatabase } from "../../../scripts/db/lib/scratch-db.mjs";
import { migrateRemote } from "../../../scripts/db/migrate-remote.mjs";
import { verifyPassword } from "../../../src/server/auth/password";
import { dockerServerUrl } from "../support/db";

const dockerUrl = dockerServerUrl();

describe.runIf(dockerUrl)("db:seed-admin:remote, rehearsed on Docker", () => {
  let url: string;
  let db: Adapter;
  let drop: () => Promise<void>;
  let dir: string;
  let file: string;

  function cli(...args: string[]) {
    const command = ["--conditions=react-server", "--import", "tsx", "scripts/db/seed-admin-remote.mts", "--rehearse-local", ...args];
    const r = spawnSync(process.execPath, command, { cwd: projectRoot, encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: url } as unknown as NodeJS.ProcessEnv });
    return { status: r.status, out: r.stdout + r.stderr };
  }
  const accounts = () => db.query("SELECT id, username, role::text AS role, is_active, password_hash, email FROM user_accounts ORDER BY id");
  const actions = async () => (await db.query("SELECT action FROM admin_audit_log ORDER BY id")).map((r) => r.action);
  const create = () => cli("--apply", "--password-file", file);

  beforeAll(async () => {
    const s = await createScratchDatabase(dockerUrl!, "pemira_seed_admin");
    ({ url, drop } = s);
    db = await openPg(url);
    await db.exec(fs.readFileSync(rolesFile, "utf8"));
    await migrateRemote(db, { apply: true, say: () => {} });
  });
  afterAll(async () => {
    await db?.close();
    await drop?.();
  });
  beforeEach(async () => {
    await db.exec("TRUNCATE elections, user_accounts, admin_audit_log, app_settings CASCADE");
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pemira-seed-admin-"));
    file = path.join(dir, "password");
    return () => fs.rmSync(dir, { recursive: true, force: true });
  });

  test("without --apply nothing is written, neither account nor file", async () => {
    const r = cli("--password-file", file);
    expect(r).toMatchObject({ status: 0, out: expect.stringContaining("would create preview-admin") });
    expect(await accounts()).toEqual([]);
    expect(fs.existsSync(file)).toBe(false);
  });

  test("creates one active admin whose password is only in the file, readable by its owner alone", async () => {
    const r = create();
    expect(r.status).toBe(0);
    const password = fs.readFileSync(file, "utf8").trim();
    expect(password.length).toBeGreaterThanOrEqual(24);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(r.out).not.toContain(password);
    const [a, ...others] = await accounts();
    expect(others).toEqual([]);
    expect(a).toMatchObject({ username: "preview-admin", role: "ADMIN", is_active: true, email: null });
    expect((await verifyPassword(password, a.password_hash)).ok).toBe(true);
    expect(await actions()).toEqual(["user.create"]);
  });

  test("a second one is refused, and the first one's password file survives", async () => {
    expect(create().status).toBe(0);
    const before = fs.readFileSync(file, "utf8");
    expect(create()).toMatchObject({ status: 3, out: expect.stringContaining("exists already") });
    expect(cli("--apply", "--password-file", `${file}2`)).toMatchObject({ status: 3, out: expect.stringContaining("preview-admin exists already") });
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(fs.existsSync(`${file}2`)).toBe(false);
    expect(await accounts()).toHaveLength(1);
  });

  test("an error in the answer to COMMIT keeps the password file: the account may exist", async () => {
    await db.exec(`CREATE FUNCTION fail_at_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'x' USING ERRCODE = 'XX000'; END $$;
      CREATE CONSTRAINT TRIGGER fail_at_commit AFTER INSERT ON user_accounts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_at_commit()`);
    try {
      expect(create()).toMatchObject({ status: 2, out: expect.stringContaining("the password file is kept") });
      expect(fs.readFileSync(file, "utf8").trim().length).toBeGreaterThanOrEqual(24);
    } finally {
      await db.exec("DROP TRIGGER fail_at_commit ON user_accounts; DROP FUNCTION fail_at_commit()");
    }
  });

  test("no file is left when the database cannot be reached", () => {
    const real = url;
    url = "postgres://postgres:x@127.0.0.1:1/pemira?sslmode=disable";
    try {
      expect(create().status).toBe(2);
    } finally {
      url = real;
    }
    expect(fs.existsSync(file)).toBe(false);
  });

  test("--remove names the other administrators and the accounts it made, and the audit row keeps them", async () => {
    expect(create().status).toBe(0);
    await db.exec(`INSERT INTO user_accounts (username, full_name, role) VALUES ('buatan', 'B', 'ADMIN'), ('panitia', 'P', 'SUPER_ADMIN'), ('operator', 'O', 'TPS_OPERATOR');
      INSERT INTO admin_audit_log (actor_account_id, action, entity_type, entity_id)
        SELECT a.id, 'user.create', 'user_account', b.id::text FROM user_accounts a, user_accounts b WHERE a.username = 'preview-admin' AND b.username = 'buatan';
      -- as createOperator writes it (src/server/tps/admin.ts): the station is the entity
      INSERT INTO admin_audit_log (actor_account_id, action, entity_type, entity_id, metadata)
        SELECT a.id, 'tps.operator.create', 'tps', '1', jsonb_build_object('account_id', b.id) FROM user_accounts a, user_accounts b WHERE a.username = 'preview-admin' AND b.username = 'operator'`);
    const r = cli("--remove", "--apply");
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/which stay: buatan \(account \d+, ADMIN\), operator \(account \d+, TPS_OPERATOR\)\n/);
    expect(r.out).toMatch(/other administrators: buatan .*, panitia /);
    const made = (await db.query("SELECT id FROM user_accounts WHERE username IN ('buatan', 'operator') ORDER BY id")).map((a) => Number(a.id));
    expect((await db.query("SELECT metadata FROM admin_audit_log WHERE action = 'user.delete'"))[0].metadata.accounts_changed_by_it).toEqual(made);
  });

  test("refused while voting is open or a vote exists; no file is left", async () => {
    await db.exec("INSERT INTO elections (id, code, name, year, status, voting_start_at, voting_end_at) VALUES (1, 'E1', 'E', 2026, 'VOTING_OPEN', now() - interval '1 hour', now() + interval '1 hour')");
    expect(create()).toMatchObject({ status: 3, out: expect.stringContaining("1 election(s) have voting open") });
    await db.exec(`UPDATE elections SET status = 'VOTING_CLOSED', voting_end_at = now() - interval '1 minute';
      INSERT INTO candidates (id, election_id, number, name) VALUES (1, 1, 1, 'A');
      INSERT INTO votes (election_id, candidate_id, token_hash, channel, cast_at) VALUES (1, 1, 'h', 'ONLINE', '2026-01-01T00:00:00+07:00')`);
    expect(create()).toMatchObject({ status: 3, out: expect.stringContaining("1 vote row(s) exist") });
    expect(await accounts()).toEqual([]);
    expect(fs.existsSync(file)).toBe(false);
  });

  test("the password file must be new, absolute and outside the project, links included", async () => {
    expect(cli("--apply")).toMatchObject({ status: 3, out: expect.stringContaining("needs --password-file") });
    expect(cli("--apply", "--password-file", "relative")).toMatchObject({ status: 3, out: expect.stringContaining("absolute") });
    for (const inside of [path.join(projectRoot, "x"), path.join(path.dirname(projectRoot), "x")]) {
      expect(cli("--apply", "--password-file", inside)).toMatchObject({ status: 3, out: expect.stringContaining("outside the project folder") });
    }
    fs.symlinkSync(projectRoot, path.join(dir, "link"));
    expect(cli("--apply", "--password-file", path.join(dir, "link", "x"))).toMatchObject({ status: 3, out: expect.stringContaining("outside the project folder") });
    expect(await accounts()).toEqual([]);
  });

  test("--remove deletes it, also while voting is open, and touches no other account", async () => {
    await db.exec("INSERT INTO user_accounts (username, full_name, role) VALUES ('panitia', 'P', 'ADMIN')");
    expect(create().status).toBe(0);
    await db.exec("INSERT INTO elections (id, code, name, year, status, voting_start_at, voting_end_at) VALUES (1, 'E1', 'E', 2026, 'VOTING_OPEN', now() - interval '1 hour', now() + interval '1 hour')");
    expect(cli("--remove")).toMatchObject({ status: 0, out: expect.stringContaining("would remove preview-admin") });
    expect(await accounts()).toHaveLength(2);
    expect(cli("--remove", "--apply")).toMatchObject({ status: 0, out: expect.stringContaining("deleted") });
    expect((await accounts()).map((a) => a.username)).toEqual(["panitia"]);
    expect(await actions()).toEqual(["user.create", "user.delete"]);
    expect(cli("--remove", "--apply")).toMatchObject({ status: 0, out: expect.stringContaining("nothing to do") });
  });

  test("--remove switches it off if data that stays names it: no password, not active, sessions ended", async () => {
    expect(create().status).toBe(0);
    await db.exec(`INSERT INTO app_settings (key, value, updated_by) SELECT 'k', 'v', id FROM user_accounts;
      INSERT INTO user_sessions (user_id, refresh_token_hash, expires_at) SELECT id, 'h', now() + interval '1 day' FROM user_accounts`);
    expect(cli("--remove", "--apply")).toMatchObject({ status: 0, out: expect.stringContaining("switched off") });
    expect(await accounts()).toEqual([expect.objectContaining({ username: "preview-admin", is_active: false, password_hash: null })]);
    expect(await db.query("SELECT 1 FROM user_sessions WHERE revoked_at IS NULL")).toEqual([]);
    expect(await actions()).toEqual(["user.create", "user.update"]);
    expect(cli("--apply", "--password-file", `${file}2`)).toMatchObject({ status: 3, out: expect.stringContaining("switched off by --remove") });
  });
});
