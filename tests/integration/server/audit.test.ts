/** src/server/audit.ts: rows are written in or outside a transaction; a voter is never paired with a candidate. */
import { beforeAll, expect, test } from "vitest";
import { loadTargetSeed } from "../support/seed";

const { writeAudit, AuditSecrecyError } = await import("@/server/audit");
const { withTx, query } = await import("@/server/db");
const { withClock } = await import("@/server/clock");

beforeAll(async () => {
  await loadTargetSeed();
});

test("a row outside a transaction carries actor, action, entity, metadata, request id and the injected time", async () => {
  const at = new Date("2026-12-21T03:04:05.000Z");
  const id = await withClock(at, () =>
    writeAudit(null, { actorAccountId: 1, action: "election.open", entityType: "election", entityId: 1, metadata: { from: "CAMPAIGN" }, requestId: "r-1" }),
  );
  const row = (await query("SELECT actor_account_id, action, entity_type, entity_id, metadata, request_id, created_at FROM admin_audit_log WHERE id = $1", [id])).rows[0];
  expect(row).toEqual({ actor_account_id: 1, action: "election.open", entity_type: "election", entity_id: "1", metadata: { from: "CAMPAIGN" }, request_id: "r-1", created_at: at });
});

test("a row inside a transaction rolls back with it", async () => {
  await expect(
    withTx(async (tx) => {
      await writeAudit(tx, { action: "roll.import.commit", entityType: "election", entityId: 1, metadata: { added: 3 } });
      throw new Error("abort");
    }),
  ).rejects.toThrow("abort");
  expect((await query("SELECT count(*)::int AS n FROM admin_audit_log WHERE action = 'roll.import.commit'")).rows[0].n).toBe(0);
});

test("a voter is never paired with a candidate, by the helper and by the table", async () => {
  await expect(writeAudit(null, { action: "vote.cast", entityType: "voter", entityId: 1, metadata: { candidate_id: 4 } })).rejects.toBeInstanceOf(AuditSecrecyError);
  await expect(writeAudit(null, { action: "x.y", entityType: "election", entityId: 1, metadata: { voter_id: 1, detail: { candidate: 2 } } })).rejects.toBeInstanceOf(AuditSecrecyError);
  await expect(writeAudit(null, { action: "candidate.update", entityType: "candidate", entityId: 4, metadata: { voter_id: 3 } })).rejects.toBeInstanceOf(AuditSecrecyError);
  // the database check stands behind the helper
  await expect(query("INSERT INTO admin_audit_log (action, entity_type, metadata) VALUES ('raw', 'voter', '{\"candidate_id\": 1}')")).rejects.toMatchObject({ code: "23514" });
  // candidate rows without a voter, and voter rows without a candidate, are fine
  await writeAudit(null, { action: "candidate.publish", entityType: "candidate", entityId: 4, metadata: { number: 1 } });
  await writeAudit(null, { action: "voter.blacklist", entityType: "voter", entityId: 6, metadata: { reason: "x" } });
});

test("action names are checked", async () => {
  await expect(writeAudit(null, { action: "Bad Action" })).rejects.toThrow(/dotted lower-case/);
});
