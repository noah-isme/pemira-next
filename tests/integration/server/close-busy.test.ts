/** Admin actions that wait for the election longer than the query timeout, as while many voters send (docs/closing-voting.md). Docker only. */
process.env.DB_QUERY_TIMEOUT_MS = "1000";
import { beforeAll, describe, expect, test } from "vitest";
import { TARGET_SEED } from "../../contract/seed/target";
import { connect, testDb } from "../support/db";
import { snapshot } from "../support/roll-import";
import { loadTargetSeed } from "../support/seed";
import { sessionCookie } from "../support/session";
import { api } from "../support/voting";

describe.skipIf(testDb().engine === "pglite")("a busy election (Docker)", () => {
  beforeAll(async () => {
    await loadTargetSeed();
  });

  test.each(["close-voting", "open-voting", "archive", "seal"])("%s: 503 ELECTION_BUSY, and nothing changed", async (action) => {
    const admin = await sessionCookie(TARGET_SEED.accounts.ADMIN.id);
    const voter = await connect();
    try {
      const before = [await snapshot("elections"), await snapshot("admin_audit_log")];
      await voter.query("BEGIN");
      await voter.query("SELECT 1 FROM elections WHERE id = 1 FOR KEY SHARE"); // a vote being recorded
      const r = await api(admin, "POST", `/admin/elections/1/actions/${action}`);
      expect([r.status, r.body.code]).toEqual([503, "ELECTION_BUSY"]);
      await voter.query("ROLLBACK");
      expect([await snapshot("elections"), await snapshot("admin_audit_log")]).toEqual(before);
    } finally {
      await voter.end();
    }
  });
});
