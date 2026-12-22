/** An import that waits for the roll longer than the query timeout says so (plan step 28). Docker only. */
process.env.DB_QUERY_TIMEOUT_MS = "1000";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { TARGET_SEED } from "../../contract/seed/target";
import { connect, testDb } from "../support/db";
import { commit, csv, preview, upload } from "../support/roll-import";
import { loadTargetSeed } from "../support/seed";
import { sessionCookie } from "../support/session";
import { startStorageStub } from "../support/storage-stub";

describe.skipIf(testDb().engine === "pglite")("a busy roll (Docker)", () => {
  let stub: Awaited<ReturnType<typeof startStorageStub>>;
  beforeAll(async () => {
    stub = await startStorageStub();
    await loadTargetSeed();
  });
  afterAll(() => stub?.stop());

  test("503 IMPORT_BUSY, and nothing imported", async () => {
    const { ROLL_ADVISORY_LOCK_NAMESPACE } = await import("@/server/locks");
    const admin = await sessionCookie(TARGET_SEED.accounts.ADMIN.id);
    const path = await upload(admin, 1, csv("Z1,A,,,2022,,,"));
    const { content_hash } = (await preview(admin, 1, path)).body.data;
    const other = await connect();
    try {
      await other.query("SELECT pg_advisory_lock($1::int4, 1)", [ROLL_ADVISORY_LOCK_NAMESPACE]);
      expect(await commit(admin, 1, path, content_hash)).toMatchObject({ status: 503, body: { code: "IMPORT_BUSY" } });
      expect((await other.query("SELECT 1 FROM voters WHERE nim = 'Z1'")).rows).toEqual([]);
    } finally {
      await other.end();
    }
  });

  test("so does one that waits for a person another election is writing: a new one, then a known one", async () => {
    const admin = await sessionCookie(TARGET_SEED.accounts.ADMIN.id);
    const other = await connect();
    try {
      for (const [nim, write] of [
        ["Z2", "INSERT INTO voters (nim, name, voter_type) VALUES ('Z2', 'Lain', 'STUDENT')"],
        ["2000000001", "UPDATE voters SET name = 'Lain' WHERE nim = '2000000001'"],
      ]) {
        const path = await upload(admin, 2, csv(`${nim},A,,,2022,,,`, "Z3,B,,,2022,,,"));
        const { content_hash } = (await preview(admin, 2, path)).body.data;
        await other.query("BEGIN");
        await other.query(write);
        expect(await commit(admin, 2, path, content_hash), nim).toMatchObject({ status: 503, body: { code: "IMPORT_BUSY" } });
        await other.query("ROLLBACK");
        expect((await other.query("SELECT 1 FROM voters WHERE nim IN ('Z2', 'Z3') OR name = 'A'")).rows).toEqual([]);
      }
    } finally {
      await other.end();
    }
  });

  test("a COMMIT without an answer is not called busy: whether it was imported is unknown", async () => {
    const admin = await sessionCookie(TARGET_SEED.accounts.ADMIN.id);
    const other = await connect();
    await other.query("CREATE FUNCTION slow_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(2); RETURN NULL; END $$");
    await other.query("CREATE CONSTRAINT TRIGGER slow_commit AFTER INSERT ON voters DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION slow_commit()");
    try {
      const path = await upload(admin, 2, csv("Z4,A,,,2022,,,"));
      const { content_hash } = (await preview(admin, 2, path)).body.data;
      expect(await commit(admin, 2, path, content_hash)).toMatchObject({ status: 500, body: { code: "INTERNAL_ERROR" } });
    } finally {
      // Waits for the transaction that is still committing.
      await other.query("DROP TRIGGER slow_commit ON voters");
      await other.query("DROP FUNCTION slow_commit()");
      await other.end();
    }
  });
});
