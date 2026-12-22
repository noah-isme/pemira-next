/** POST /api/preview/checks (plan step 18) against the suite's engine: the voting rules, and what the answer contains. */
import pg from "pg";
import { afterAll, beforeEach, expect, test, vi } from "vitest";
import { testDb } from "../support/db";
import { dispatch } from "../support/dispatch";

const SECRET = "integration-test-only-preview-check-secret";
process.env.VERCEL_ENV = "preview";
process.env.VERCEL_REGION = "dub1";
process.env.PREVIEW_CHECK_SECRET = SECRET;

const { query } = await import("@/server/db");
const { scryptComputations } = await import("@/server/auth/password");
const { POOLER_CASES } = await import("@/server/preview/pooler-cases");

const post = async () => {
  const r = await dispatch("http://localhost/api/preview/checks", { method: "POST", headers: { authorization: `Bearer ${SECRET}` } });
  const text = await r.text();
  return { status: r.status, text, body: JSON.parse(text) };
};
const election = (status: string, from: string, to: string) =>
  query(`INSERT INTO elections (id, code, name, year, status, voting_start_at, voting_end_at) VALUES (1, 'E1', 'E', 2026, $1::election_status, now() + $2::interval, now() + $3::interval)`, [status, from, to]);

beforeEach(async () => {
  await query("TRUNCATE elections CASCADE");
});
afterAll(() => {
  delete process.env.VERCEL_ENV;
});

test.each([
  ["an election with voting open", () => election("VOTING_OPEN", "-1 hour", "1 hour")],
  ["an election the next read would open", () => election("CAMPAIGN", "-1 hour", "1 hour")],
  [
    "a vote row",
    async () => {
      await election("VOTING_CLOSED", "-2 hours", "-1 hour");
      await query("INSERT INTO candidates (id, election_id, number, name) VALUES (1, 1, 1, 'A')");
      await query("INSERT INTO votes (election_id, candidate_id, token_hash, channel, cast_at) VALUES (1, 1, 'h', 'ONLINE', '2026-01-01T00:00:00+07:00')");
    },
  ],
])("refused, and nothing is run or hashed, with %s", async (_what, arrange) => {
  await arrange();
  const hashes = scryptComputations();
  const r = await post();
  expect(r).toMatchObject({ status: 409, body: { code: "VOTING_PRESENT" } });
  expect(scryptComputations()).toBe(hashes);
});

// PGlite has one backend, so several transactions at once (the exhaustion case) cannot be held open there.
const onDocker = test.runIf(testDb().engine === "docker");

onDocker("runs every case and measures hashing; the answer holds names, results and timings only", async () => {
  await election("CAMPAIGN", "1 hour", "2 hours"); // planned, not open: no reason to refuse
  const r = await post();
  expect(r.status).toBe(200);
  const { data } = r.body;
  expect(data).toMatchObject({ ok: true, region: "dub1", node: process.version, hashing: { params: { ln: 15, r: 8, p: 1 } } });
  expect(data.pooler.map((c: { name: string }) => c.name)).toEqual(POOLER_CASES.map(([name]) => name));
  for (const c of data.pooler) expect(Object.keys(c).sort()).toEqual(["ms", "name", "ok"]);
  expect(data.hashing.single).toHaveLength(5);
  for (const h of [...data.hashing.single, data.hashing.parallel]) {
    expect(h.wallMs).toBeGreaterThan(0);
    expect(h.cpuMs).toBeGreaterThan(0);
  }
  expect(data.hashing.parallel).toMatchObject({ hashes: 4, atOnce: 2 });
  if (process.platform === "linux") expect(data.hashing.threadPool.threads).toBe(Number(process.env.UV_THREADPOOL_SIZE ?? 4));
  const u = new URL(testDb().url);
  for (const v of [u.host, u.hostname, testDb().url, SECRET]) expect(r.text).not.toContain(v);
  expect((await query("SELECT to_regclass('public.pemira_pooler_probe') AS t")).rows[0].t).toBeNull();
}, 60_000);

onDocker("the probe rows are taken back with ROLLBACK on a connection that is kept", async () => {
  const sent: string[] = [];
  const real = pg.Client.prototype.query as (...a: unknown[]) => unknown;
  const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
    const q = args[0] as string | { text: string };
    sent.push(typeof q === "string" ? q : q.text);
    return real.apply(this, args);
  } as typeof pg.Client.prototype.query);
  const ended = vi.spyOn(pg.Client.prototype, "end");
  try {
    const [, run] = POOLER_CASES.find(([name]) => name === "a 20000-row transaction")!;
    await run();
    const last = sent.findLastIndex((q) => q.startsWith("SELECT count(*) AS n FROM public.pemira_pooler_probe"));
    expect(sent[last + 1]).toBe("ROLLBACK");
    expect(ended).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
    ended.mockRestore();
  }
}, 60_000);

onDocker("a failing case is reported without identifiers, values or a stack, and the others still run", async () => {
  // The probe table exists already, so the 20,000-row case fails with an error that names it.
  await query("CREATE TABLE public.pemira_pooler_probe (id int)");
  try {
    const r = await post();
    expect(r).toMatchObject({ status: 200, body: { data: { ok: false } } });
    const failed = r.body.data.pooler.filter((c: { ok: boolean }) => !c.ok);
    expect(failed).toEqual([{ name: "a 20000-row transaction", ok: false, ms: expect.any(Number), error: "42P07: relation [redacted] already exists" }]);
    expect(r.body.data.pooler).toHaveLength(5);
  } finally {
    await query("DROP TABLE public.pemira_pooler_probe");
  }
}, 60_000);

test("if the state of the election cannot be read, nothing runs", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await query("ALTER TABLE elections RENAME COLUMN admin_closed_at TO hidden");
  try {
    const hashes = scryptComputations();
    expect(await post()).toMatchObject({ status: 503, body: { code: "DATABASE_CHECK_FAILED", message: "42703: column [redacted] does not exist" } });
    expect(scryptComputations()).toBe(hashes);
  } finally {
    await query("ALTER TABLE elections RENAME COLUMN hidden TO admin_closed_at");
    log.mockRestore();
  }
});
