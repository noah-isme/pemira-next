/** Issuing and revoking activation codes that wait for an account longer than the query timeout (plan step 29). Docker only. */
process.env.DB_QUERY_TIMEOUT_MS = "1000";
import { beforeAll, describe, expect, test } from "vitest";
import { TARGET_SEED } from "../../contract/seed/target";
import { connect, testDb } from "../support/db";
import { snapshot } from "../support/roll-import";
import { loadTargetSeed } from "../support/seed";
import { sessionCookie } from "../support/session";
import { api } from "../support/voting";

const PATH = "/admin/elections/1/voters/activation-codes";

describe.skipIf(testDb().engine === "pglite")("a busy account (Docker)", () => {
  beforeAll(async () => {
    await loadTargetSeed();
    const { query } = await import("@/server/db");
    await query("INSERT INTO user_accounts (username, full_name, role, voter_id) VALUES ('2000000005', 'Lima', 'STUDENT', 5)");
  });

  test("503 CODES_BUSY, and nothing issued or revoked", async () => {
    const admin = await sessionCookie(TARGET_SEED.accounts.ADMIN.id);
    const other = await connect();
    const whileLocked = async (body: object, path = PATH) => {
      await other.query("BEGIN");
      await other.query("SELECT 1 FROM user_accounts WHERE username = '2000000005' FOR UPDATE");
      // Only the record of the 503 itself is new.
      const before = await snapshot("admin_audit_log");
      expect(await api(admin, "POST", path, body)).toMatchObject({ status: 503, body: { code: "CODES_BUSY" } });
      await other.query("ROLLBACK");
      expect(await snapshot("admin_audit_log")).toEqual(before);
    };
    try {
      await whileLocked({});
      const issued = await api(admin, "POST", PATH, {});
      expect(issued.body.data.issued).toBe(1);
      await whileLocked({ batch_id: issued.body.data.batch_id, confirm_count: 1 }, `${PATH}/revoke`);
      expect((await api(admin, "GET", PATH)).body.data.items).toMatchObject([{ count: 1, live: 1 }]);
    } finally {
      await other.end();
    }
  });
});
