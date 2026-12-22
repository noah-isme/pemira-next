/** The voter roll import against casts, a close and another import (plan step 28, lock table), and its speed. Docker only. */
process.env.DB_POOL_MAX = "10";
import type { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { TARGET_SEED } from "../../contract/seed/target";
import { interleave, type Operation } from "../support/concurrency";
import { connect, testDb } from "../support/db";
import { commit, csv, preview, upload } from "../support/roll-import";
import { loadTargetSeed } from "../support/seed";
import { sessionCookie } from "../support/session";
import { startStorageStub } from "../support/storage-stub";
import { cast, key, resetVotes, tally } from "../support/voting";

const { query, withTx } = await import("@/server/db");
const { readRollFile } = await import("@/server/roll/import-file");
const { importInTx } = await import("@/server/roll/import");
const { closeVoting } = await import("@/server/election/admin");
const { castOnlineInTx } = await import("@/server/voting/cast");
const { castKeyHash } = await import("@/server/voting/http");

const actor = { accountId: 1, sessionId: 1, requestId: "test" };
const VOTER = 1;

describe.skipIf(testDb().engine === "pglite")("the import under contention (Docker)", () => {
  let observer: Client;
  let stub: Awaited<ReturnType<typeof startStorageStub>>;
  let admin = "";
  let nim = "";
  let seq = 0;

  beforeAll(async () => {
    stub = await startStorageStub();
    await loadTargetSeed();
    observer = await connect();
    admin = await sessionCookie(TARGET_SEED.accounts.ADMIN.id);
    nim = (await query<{ nim: string }>("SELECT nim FROM voters WHERE id = $1", [VOTER])).rows[0].nim;
  });
  afterAll(async () => {
    await observer?.end();
    stub?.stop();
  });
  beforeEach(resetVotes);

  /** Changes the casting voter's name and adds a new voter; pauses with every lock held. No deadlock retry. */
  const importOp = (election = 1, extra = `C${++seq},Baru,,,2022,,,`): Operation => (pause) =>
    withTx(async (tx) => {
      const file = readRollFile(new TextEncoder().encode(csv(`${nim},Nama ${++seq},Fakultas Contoh Ekonomi,,${2000 + seq},,,`, extra)));
      const r = await importInTx(tx, election, file, "0".repeat(64), actor);
      await pause();
      return r.summary;
    });
  const castOp: Operation = (pause) =>
    withTx(async (tx) => {
      const r = await castOnlineInTx(tx, { electionId: 1, voterId: VOTER, candidateId: 1, keyHash: castKeyHash(1, VOTER, key()) });
      await pause();
      return r;
    });

  test("an import and a cast by a voter in it: neither waits, whichever started first", async () => {
    for (const [first, second] of [[importOp(), castOp], [castOp, importOp()]]) {
      await resetVotes();
      const r = await interleave(observer, first, second);
      expect([r.first.status, r.second.status, r.secondWaited]).toEqual(["fulfilled", "fulfilled", false]);
      expect(await tally()).toEqual({ 1: 1 });
      expect((await query("SELECT has_voted FROM voter_status WHERE election_id = 1 AND voter_id = $1", [VOTER])).rows).toEqual([{ has_voted: true }]);
    }
  });

  test("the cast endpoint answers while an import is uncommitted", async () => {
    const cookie = await sessionCookie(TARGET_SEED.accounts.STUDENT.id);
    const r = await interleave(observer, importOp(), () => cast(cookie, 1));
    expect(r).toMatchObject({ first: { status: "fulfilled" }, second: { value: { status: 200 } }, secondWaited: false });
  });

  test("a close waits for the import and then succeeds; an import behind a close is refused", async () => {
    const r = await interleave(observer, importOp(), () => closeVoting(1, actor));
    expect([r.first.status, r.second.status, r.secondWaited]).toEqual(["fulfilled", "fulfilled", true]);
    expect((await query("SELECT status::text AS status FROM elections WHERE id = 1")).rows).toEqual([{ status: "VOTING_CLOSED" }]);

    await resetVotes();
    const closing: Operation = (pause) =>
      withTx(async (tx) => {
        const { lockElectionForUpdate } = await import("@/server/locks");
        await lockElectionForUpdate(tx, 1);
        await tx.query("UPDATE elections SET status = 'VOTING_CLOSED', admin_closed_at = now() WHERE id = 1");
        await pause();
      });
    const late = await interleave(observer, closing, importOp());
    expect(late).toMatchObject({ first: { status: "fulfilled" }, second: { status: "rejected", reason: { code: "VOTING_ENDED" } }, secondWaited: true });
  });

  test("two imports into one election run one after the other; into two elections both succeed", async () => {
    const same = `S${++seq},Sama,,,2022,,,`;
    const r = await interleave(observer, importOp(1, same), importOp(1, same));
    expect(r).toMatchObject({ first: { value: { new_voters: 1, new_accounts: 1 } }, second: { value: { new_voters: 0, new_accounts: 0 } }, secondWaited: true });

    const file = csv(...Array.from({ length: 300 }, (_, i) => `T${i},Dua ${i},,,2022,,,`));
    const paths = [await upload(admin, 1, file), await upload(admin, 1, file)];
    const { content_hash } = (await preview(admin, 1, paths[0])).body.data;
    const both = await Promise.all(paths.map((p) => commit(admin, 1, p, content_hash)));
    expect(both.map((x) => [x.status, x.body.data.summary.new_voters, x.body.data.summary.unchanged_voters]).sort()).toEqual([[200, 0, 300], [200, 300, 0]]);

    const other = await interleave(observer, importOp(1), importOp(2));
    expect([other.first.status, other.second.status]).toEqual(["fulfilled", "fulfilled"]);
  });

  test("the same new person imported into two elections at once: the second keeps the first's data and type", async () => {
    const { upsertVoter } = await import("@/server/roll/admin");
    const second = csv("Q001,Dosen Lengkap,,,2022,,,");
    const path = await upload(admin, 2, second);
    const { content_hash } = (await preview(admin, 2, path)).body.data;
    const first = (nim: string): Operation => (pause) =>
      withTx(async (tx) => {
        const file = readRollFile(new TextEncoder().encode(csv(`${nim},Dosen Lengkap,Fakultas Contoh Ekonomi,,,${nim}@example.test,0811,LECTURER`)));
        await importInTx(tx, 1, file, "0".repeat(64), actor);
        await pause();
      });
    const stored = async (nim: string) =>
      (
        await query(
          `SELECT v.name, v.email, v.phone, v.faculty_code, v.voter_type, v.lecturer_id IS NOT NULL AS lecturer, a.role::text AS role,
                  (SELECT count(*) FROM students WHERE nim = $1) AS students, (SELECT count(*) FROM election_voters WHERE nim = $1) AS rolls
             FROM voters v JOIN user_accounts a ON a.voter_id = v.id WHERE v.nim = $1`,
          [nim],
        )
      ).rows;
    const kept = { name: "Dosen Lengkap", phone: "0811", faculty_code: "FEB", voter_type: "LECTURER", lecturer: true, role: "LECTURER", students: 0, rolls: 2 };

    const r = await interleave(observer, first("Q001"), () => commit(admin, 2, path, content_hash));
    expect(r).toMatchObject({ first: { status: "fulfilled" }, second: { value: { status: 200 } }, secondWaited: true });
    // The answer describes the second run: a known voter, whose cohort year was added.
    expect((r.second as PromiseFulfilledResult<Awaited<ReturnType<typeof commit>>>).value.body.data.summary).toMatchObject({ new_voters: 1, known_voters: 1, overwritten_voters: 1, new_accounts: 0 });
    expect(await stored("Q001")).toEqual([{ ...kept, email: "Q001@example.test" }]);

    // The single-voter form: what it is not given stays.
    const form = await interleave(observer, first("Q002"), () => upsertVoter(2, { nim: "Q002", name: "Dosen Lengkap", voterType: "LECTURER" }, actor));
    expect(form).toMatchObject({ second: { status: "fulfilled", value: { created_voter: false, created_election_voter: true } }, secondWaited: true });
    expect(await stored("Q002")).toEqual([{ ...kept, email: "Q002@example.test" }]);
  });

  test("20,000 rows are committed within 60 s", async () => {
    const roll = (name: string) =>
      csv(...Array.from({ length: 20_000 }, (_, i) => `K${String(i).padStart(6, "0")},${name} ${i},Fakultas Contoh Teknik,Teknik Contoh Informatika,2022,k${i}@example.test,0812${i},`));
    const run = async (content: string) => {
      const path = await upload(admin, 1, content);
      let at = performance.now();
      const p = await preview(admin, 1, path);
      const previewed = performance.now() - at;
      at = performance.now();
      const c = await commit(admin, 1, path, p.body.data.content_hash);
      return { c, previewed: Math.round(previewed), committed: Math.round(performance.now() - at) };
    };
    const added = await run(roll("Pemilih"));
    expect(added.c.body.data.summary).toMatchObject({ new_voters: 20_000, new_accounts: 20_000, rejected_rows: 0 });
    const renamed = await run(roll("Nama Baru"));
    expect(renamed.c.body.data.summary).toMatchObject({ updated_voters: 20_000, new_accounts: 0 });
    console.log(`[roll import, 20,000 rows] new: preview ${added.previewed} ms, commit ${added.committed} ms; renamed: preview ${renamed.previewed} ms, commit ${renamed.committed} ms`);
    for (const r of [added, renamed]) expect(r.committed).toBeLessThan(60_000);
    expect((await (await fetch(`${stub.url}/__uploads`)).json()) as unknown[]).toEqual([]);
  }, 240_000);
});
