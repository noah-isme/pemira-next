// pnpm db:seed-admin:remote                                                   read-only: says what it would do
// pnpm db:seed-admin:remote --apply --password-file <new file>                WRITES one account
// pnpm db:seed-admin:remote --remove [--apply]                                WRITES: takes it away again
// (each with --rehearse-local against a local stand-in)
//
// The administrator for trying out a private preview (plan step 18): exactly one account with a fixed name, role ADMIN,
// a random password. The password goes to a new file (mode 600) outside the repository and nowhere else. It must be
// removed before a real election: nobody should hold an administrator that no person answers for.
//
// Making it is refused, with no override, while any vote row exists or any election has voting open (the rules of
// db:reset:remote). Removing it is never refused. It is deleted; if data that must stay names it, it is switched off
// instead: no password, not active, its sessions ended.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeAudit } from "@/server/audit";
import { revokeLiveCodes } from "@/server/auth/account-codes";
import { hashPassword } from "@/server/auth/password";
import { now } from "@/server/clock";
import { getPool, sqlState, withTx, type Tx } from "@/server/db";
import { lockAccounts, lockSessionsOfAccounts } from "@/server/locks";
import { lockAccountForDelete } from "@/server/tps/admin";
import { pointAppAt } from "./lib/app-env.mjs";
import { projectRoot } from "./lib/db.mjs";
import { RefusedError, runRemoteCommand } from "./lib/remote-cli.mjs";
import { resolveRemoteDatabase } from "./lib/remote-env.mjs";
import { assertNoVoting } from "./lib/voting-guard.mjs";

const USERNAME = "preview-admin";
const FULL_NAME = "Admin uji pratinjau (hapus sebelum pemilu)";

type Account = { id: number; role: string; is_active: boolean };
const find = async (tx: Tx) => (await tx.query<Account>("SELECT id, role::text AS role, is_active FROM user_accounts WHERE username = $1", [USERNAME])).rows[0];
const guard = (tx: Tx) => assertNoVoting({ query: async (sql, params) => (await tx.query(sql, params)).rows }, { what: `create ${USERNAME}` });

async function assertCanCreate(tx: Tx) {
  await guard(tx);
  const found = await find(tx);
  if (found?.is_active) throw new RefusedError(`${USERNAME} exists already; take it away with --remove --apply first`);
  if (found) throw new RefusedError(`${USERNAME} exists already, switched off by --remove because data that stays names it (for example app_settings.updated_by)`);
}

/** The file's real place: its folder must exist and must not be in the repository, not even through a link. */
function passwordPath(given: string): string {
  if (!path.isAbsolute(given)) throw new RefusedError("--password-file must be an absolute path");
  const file = path.join(fs.realpathSync(path.dirname(given)), path.basename(given));
  const inside = path.relative(fs.realpathSync(path.dirname(projectRoot)), file);
  if (!inside.startsWith("..") && !path.isAbsolute(inside)) throw new RefusedError("--password-file must be outside the project folder");
  return file;
}

async function create(file: string, say: (m: string) => void): Promise<number> {
  const password = randomBytes(24).toString("base64url");
  // Before anything is written to the database; "wx" never replaces a file that is there.
  fs.writeFileSync(file, `${password}\n`, { mode: 0o600, flag: "wx" });
  let commitSent = false;
  try {
    const hash = await hashPassword(password);
    return await withTx(async (tx) => {
      await assertCanCreate(tx);
      const { id } = (
        await tx.query<{ id: number }>(
          `INSERT INTO user_accounts (username, email, full_name, password_hash, role, is_active, activated_at)
           VALUES ($1, NULL, $2, $3, 'ADMIN', true, $4) RETURNING id`,
          [USERNAME, FULL_NAME, hash, now()],
        )
      ).rows[0];
      await writeAudit(tx, { action: "user.create", entityType: "user_account", entityId: id, metadata: { role: "ADMIN", by: "db:seed-admin:remote" } });
      commitSent = true; // the last statement: from here on the account may exist, whatever error comes back
      return id;
    });
  } catch (e) {
    if (commitSent) say(`it is not known whether ${USERNAME} was created: the password file is kept; look with --remove (without --apply)`);
    else fs.rmSync(file, { force: true });
    throw e;
  }
}

/** Accounts it made or gave a password: with the account gone nothing else would lead to them. */
const accountsBy = async (tx: Tx, id: number) =>
  (
    await tx.query<Account & { username: string }>(
      `SELECT id, username, role::text AS role, is_active FROM user_accounts
        WHERE id <> $1 AND EXISTS (SELECT 1 FROM admin_audit_log l WHERE l.actor_account_id = $1
          AND ((l.entity_type = 'user_account' AND l.entity_id = user_accounts.id::text)
            OR (l.action LIKE 'tps.operator.%' AND l.metadata->>'account_id' = user_accounts.id::text))) ORDER BY id`,
      [id],
    )
  ).rows;
const otherAdmins = async (tx: Tx, id: number) =>
  (await tx.query<Account & { username: string }>("SELECT id, username, role::text AS role, is_active FROM user_accounts WHERE id <> $1 AND role::text IN ('ADMIN', 'SUPER_ADMIN') ORDER BY id", [id])).rows;

async function remove(id: number): Promise<"deleted" | "switched off"> {
  try {
    await withTx(async (tx) => {
      await lockAccountForDelete(tx, id);
      const touched = (await accountsBy(tx, id)).map((a) => a.id); // under the lock: an account it is just making counts too
      await tx.query("DELETE FROM user_accounts WHERE id = $1 AND username = $2", [id, USERNAME]);
      await writeAudit(tx, { action: "user.delete", entityType: "user_account", entityId: id, metadata: { by: "db:seed-admin:remote", accounts_changed_by_it: touched } });
    }, { retry: true });
    return "deleted";
  } catch (e) {
    if (sqlState(e) !== "23503") throw e;
  }
  await withTx(async (tx) => {
    await lockAccounts(tx, [id]);
    const sessions = await lockSessionsOfAccounts(tx, [id], { unrevokedOnly: true });
    await tx.query("UPDATE user_accounts SET is_active = false, password_hash = NULL, updated_at = $3 WHERE id = $1 AND username = $2", [id, USERNAME, now()]);
    await revokeLiveCodes(tx, [id]);
    await tx.query("UPDATE user_sessions SET revoked_at = $2 WHERE id = ANY($1::bigint[])", [sessions, now()]);
    await writeAudit(tx, { action: "user.update", entityType: "user_account", entityId: id, metadata: { fields: ["is_active", "password_hash"], by: "db:seed-admin:remote" } });
  }, { retry: true });
  return "switched off";
}

await runRemoteCommand("db:seed-admin:remote", { flags: ["apply", "remove"], values: ["password-file"] }, async ({ opts, env, rehearse, say }) => {
  const apply = opts.apply === true;
  const given = opts["password-file"];
  if (opts.remove === true && given !== undefined) throw new RefusedError("--remove takes no --password-file");
  if (opts.remove !== true && apply && typeof given !== "string") throw new RefusedError("--apply needs --password-file <new file outside the project folder>");
  const file = typeof given === "string" ? passwordPath(given) : null;
  if (file && fs.existsSync(file)) throw new RefusedError("the --password-file exists already; name a new one");
  pointAppAt(resolveRemoteDatabase({ rehearse, env }), env);
  try {
    if (opts.remove === true) {
      const { found, touched, admins } = await withTx(async (tx) => {
        const a = await find(tx);
        return { found: a, touched: a ? await accountsBy(tx, a.id) : [], admins: await otherAdmins(tx, a?.id ?? 0) };
      }, { readOnly: true });
      const list = (l: (Account & { username: string })[]) => l.map((a) => `${a.username} (account ${a.id}, ${a.role}${a.is_active ? "" : ", not active"})`).join(", ") || "none";
      if (found) say(`accounts it created or changed, which stay: ${list(touched)}`);
      say(`other administrators: ${list(admins)}`);
      if (!found) {
        say(`${USERNAME} does not exist; nothing to do`);
      } else if (!apply) {
        say(`would remove ${USERNAME} (account ${found.id}, ${found.role}, ${found.is_active ? "active" : "not active"}); add --apply`);
      } else {
        say(`${USERNAME} (account ${found.id}) ${await remove(found.id)}`);
      }
      return 0;
    }
    if (!apply || !file) {
      await withTx(assertCanCreate, { readOnly: true });
      say(`would create ${USERNAME}, role ADMIN, with a random password; add --apply --password-file <new file>`);
      return 0;
    }
    say(`${USERNAME} created (account ${await create(file, say)}, role ADMIN); its password is in the --password-file`);
    say("remove it before a real election: pnpm db:seed-admin:remote --remove --apply");
    return 0;
  } finally {
    await getPool().end();
  }
});
