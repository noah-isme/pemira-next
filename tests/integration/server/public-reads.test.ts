/**
 * Public reads of plan step 20 on this engine: the lazy status update (its own short transaction, applied at
 * the boundary instants of the injectable clock), the current-election fallback, the caching policy of every
 * public route, and the candidate photo proxied from the media bucket (storage stand-in with the real bucket
 * limits). The lock-table checks of the lazy update against concurrent row locks run on Docker only (PGlite
 * serialises connections, so row locks never contend there).
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { projectRoot } from "../../../scripts/db/lib/db.mjs";
import { connect, testDb } from "../support/db";
import { dispatch } from "../support/dispatch";
import { loadTargetSeed } from "../support/seed";

const KEY = "sb_secret_public-reads-test";
const cfg = JSON.parse(fs.readFileSync(path.join(projectRoot, "db/storage/buckets.json"), "utf8")).buckets;

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

// The storage stand-in must be configured before the server modules read the environment.
const port = await freePort();
const stub: ChildProcess = spawn(process.execPath, ["tests/e2e/support/supabase-stub.mjs", String(port), "--buckets", "db/storage/buckets.json", "--secret", KEY], {
  cwd: projectRoot,
  env: { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv,
  stdio: ["ignore", "pipe", "inherit"],
});
await new Promise<void>((resolve) => stub.stdout!.on("data", (c) => String(c).includes("listening") && resolve()));
process.env.SUPABASE_URL = `http://127.0.0.1:${port}`;
process.env.SUPABASE_SECRET_KEY = KEY;
process.env.SUPABASE_MEDIA_BUCKET = cfg.media.default;

const { withClock } = await import("@/server/clock");
const { storage } = await import("@/server/storage");
const { applyLazyStatus, getCurrentElection, getElectionRow, LAZY_UPDATE_LOCK_TIMEOUT_MS } = await import("@/server/election/public");
const { withTx } = await import("@/server/db");
const { lockElectionForUpdate, lockElectionKeyShare } = await import("@/server/locks");

const get = (p: string, headers: Record<string, string> = {}) => dispatch(`http://localhost/api/v1${p}`, { headers });

async function sql<R = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<R[]> {
  const c = await connect();
  try {
    return (await c.query(text, params)).rows as R[];
  } finally {
    await c.end();
  }
}
const statusOf = async (id: number) => (await sql<{ status: string }>("SELECT status::text AS status FROM elections WHERE id = $1", [id]))[0].status;
/**
 * A route's lazy status update is best effort: a failure is only logged and the read still answers 200 with the
 * old status. Run a read through this so such a failure is reported with its SQLSTATE and message instead of
 * showing up as a bare "expected VOTING_OPEN to be VOTING_CLOSED".
 */
async function readCleanly(at: Date, path: string): Promise<Response> {
  const warn = vi.spyOn(console, "warn");
  try {
    const res = await withClock(at, () => get(path));
    expect(warn.mock.calls.map((c) => c.join(" ")), `warnings of GET ${path}`).toEqual([]);
    expect(res.status, path).toBe(200);
    return res;
  } finally {
    warn.mockRestore();
  }
}
const windowOf = async (id: number) => (await sql<{ s: Date; e: Date }>("SELECT voting_start_at AS s, voting_end_at AS e FROM elections WHERE id = $1", [id]))[0];
const setStatus = (id: number, status: string) => sql("UPDATE elections SET status = $2::election_status WHERE id = $1", [id, status]);

beforeAll(async () => {
  await loadTargetSeed();
});
afterAll(() => {
  stub?.kill();
});

describe(`lazy status update on ${testDb().engine}`, () => {
  test("GET /elections opens a REGISTRATION election exactly at its voting start, not one millisecond before", async () => {
    const w = await windowOf(2);
    const statuses = await sql<{ id: number; status: string }>("SELECT id, status::text AS status FROM elections ORDER BY id");
    try {
      let res = await readCleanly(new Date(w.s.getTime() - 1), "/elections");
      expect(await statusOf(2)).toBe("REGISTRATION");
      res = await readCleanly(w.s, "/elections");
      const body = (await res.json()) as { id: number; status: string; current_phase?: string }[];
      expect(body.find((e) => e.id === 2)).toMatchObject({ status: "VOTING_OPEN", current_phase: "VOTING" });
      expect(await statusOf(2)).toBe("VOTING_OPEN");
      // At that instant election 1's voting has ended: the same list read closed it too, each in its own update.
      expect(body.find((e) => e.id === 1)).toMatchObject({ status: "VOTING_CLOSED" });
    } finally {
      for (const r of statuses) await setStatus(r.id, r.status);
    }
  });

  test("GET /elections/current closes the open election exactly at its voting end, not one millisecond before", async () => {
    const w = await windowOf(1);
    try {
      let res = await readCleanly(new Date(w.e.getTime() - 1), "/elections/current");
      expect(((await res.json()) as { status: string }).status).toBe("VOTING_OPEN");
      expect(await statusOf(1)).toBe("VOTING_OPEN");
      res = await readCleanly(w.e, "/elections/current");
      expect(((await res.json()) as { id: number; status: string }).status).toBe("VOTING_CLOSED");
      expect(await statusOf(1)).toBe("VOTING_CLOSED");
      // A second read changes nothing more.
      await readCleanly(w.e, "/elections/current");
      expect(await statusOf(1)).toBe("VOTING_CLOSED");
    } finally {
      await setStatus(1, "VOTING_OPEN");
    }
  });

  test("a read opens a DRAFT election at its voting start, and never an admin-closed one inside its window", async () => {
    const w4 = await windowOf(4);
    const w7 = await windowOf(7);
    await sql("UPDATE elections SET admin_closed_at = now() WHERE id = 4");
    try {
      const logs: string[] = [];
      const e4 = (await getElectionRow(4))!;
      expect(await withClock(new Date(w4.s.getTime() + 1), () => applyLazyStatus(e4, (l) => logs.push(l)))).toBe("CAMPAIGN");
      expect(await statusOf(4)).toBe("CAMPAIGN");
      expect(logs).toEqual([]); // refused by the transition rule, not by a failed UPDATE
      const e7 = (await getElectionRow(7))!;
      expect(await withClock(new Date(w7.s.getTime() - 1), () => applyLazyStatus(e7))).toBe("DRAFT");
      expect(await statusOf(7)).toBe("DRAFT");
      expect(await withClock(w7.s, () => applyLazyStatus(e7))).toBe("VOTING_OPEN");
      expect(await statusOf(7)).toBe("VOTING_OPEN");
    } finally {
      await setStatus(7, "DRAFT");
      await sql("UPDATE elections SET admin_closed_at = NULL WHERE id = 4");
    }
  });

  test("the update is a compare-and-set: a status written meanwhile is not overwritten", async () => {
    const w = await windowOf(2);
    const stale = (await getElectionRow(2))!; // read as REGISTRATION
    await setStatus(2, "DRAFT"); // an admin acts in between
    try {
      expect(await withClock(w.s, () => applyLazyStatus(stale))).toBe("REGISTRATION");
      expect(await statusOf(2)).toBe("DRAFT");
    } finally {
      await setStatus(2, "REGISTRATION");
    }
  });

  test("a schedule moved meanwhile is not overruled: neither opened at the old start nor closed at the old end", async () => {
    const w = await windowOf(7);
    const shift = (by: string) => sql(`UPDATE elections SET voting_start_at = voting_start_at + interval '${by}', voting_end_at = voting_end_at + interval '${by}' WHERE id = 7`);
    try {
      const draft = (await getElectionRow(7))!;
      await shift("7 days");
      expect(await withClock(w.s, () => applyLazyStatus(draft))).toBe("DRAFT");
      expect(await statusOf(7)).toBe("DRAFT");
      await shift("-7 days");
      await setStatus(7, "VOTING_OPEN");
      const open = (await getElectionRow(7))!;
      await shift("7 days");
      await withClock(w.e, () => applyLazyStatus(open));
      expect(await statusOf(7)).toBe("VOTING_OPEN");
    } finally {
      await setStatus(7, "DRAFT");
      await sql("UPDATE elections SET voting_start_at = $1, voting_end_at = $2 WHERE id = 7", [w.s, w.e]);
    }
  });

  test("the read refuses to run its update inside another transaction (it is never nested in a lock holder)", async () => {
    const w = await windowOf(2);
    const e = (await getElectionRow(2))!;
    const logs: string[] = [];
    await withTx(async () => {
      await withClock(w.s, () => applyLazyStatus(e, (l) => logs.push(l)));
    });
    expect(logs.join("\n")).toMatch(/PoolQueryInsideTransaction|inside/i);
    expect(await statusOf(2)).toBe("REGISTRATION");
  });

  test.runIf(testDb().engine === "docker")("a cast's FOR KEY SHARE on the election does not delay the update (Docker)", async () => {
    const w = await windowOf(2);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = withTx(async (tx) => {
      await lockElectionKeyShare(tx, 2);
      locked();
      await held;
    });
    // The holder's transaction runs in its own async context; the read below is outside it.
    await isLocked;
    try {
      const e = (await getElectionRow(2))!;
      const t0 = Date.now();
      expect(await withClock(w.s, () => applyLazyStatus(e))).toBe("VOTING_OPEN");
      expect(Date.now() - t0).toBeLessThan(LAZY_UPDATE_LOCK_TIMEOUT_MS / 2);
    } finally {
      release();
      await holder;
      await setStatus(2, "REGISTRATION");
    }
  });

  test.runIf(testDb().engine === "docker")("behind a close's FOR UPDATE the read gives up its update after the lock timeout and answers (Docker)", async () => {
    const w = await windowOf(2);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = withTx(async (tx) => {
      await lockElectionForUpdate(tx, 2);
      locked();
      await held;
    });
    await isLocked;
    try {
      const logs: string[] = [];
      const e = (await getElectionRow(2))!;
      const t0 = Date.now();
      expect(await withClock(w.s, () => applyLazyStatus(e, (l) => logs.push(l)))).toBe("REGISTRATION");
      const waited = Date.now() - t0;
      expect(waited).toBeGreaterThanOrEqual(LAZY_UPDATE_LOCK_TIMEOUT_MS - 50);
      expect(waited).toBeLessThan(LAZY_UPDATE_LOCK_TIMEOUT_MS + 2000);
      expect(logs.join("\n")).toContain("55P03");
    } finally {
      release();
      await holder;
    }
    expect(await statusOf(2)).toBe("REGISTRATION");
  });
});

describe(`current election fallback on ${testDb().engine}`, () => {
  test("an active_election_id naming no election falls back to REGISTRATION before CAMPAIGN before VOTING_OPEN", async () => {
    await sql("UPDATE app_settings SET value = '999' WHERE key = 'active_election_id'");
    try {
      const body = (await (await get("/elections/current")).json()) as { id: number; status: string };
      expect(body).toMatchObject({ id: 2, status: "REGISTRATION" });
    } finally {
      await sql("UPDATE app_settings SET value = '1' WHERE key = 'active_election_id'");
    }
  });

  test("a due draft found by the last fallback is opened too, so that every caller sees the same", async () => {
    await sql("UPDATE app_settings SET value = '' WHERE key = 'active_election_id'");
    const before = await sql<{ id: number; status: string }>("SELECT id, status::text AS status FROM elections ORDER BY id");
    const w = await windowOf(7);
    await sql("UPDATE elections SET status = 'ARCHIVED' WHERE id <> 7");
    try {
      const e = await withClock(w.s, () => getCurrentElection());
      expect(e).toMatchObject({ id: 7, status: "VOTING_OPEN" });
      expect(await statusOf(7)).toBe("VOTING_OPEN");
    } finally {
      for (const r of before) await setStatus(r.id, r.status);
      await sql("UPDATE app_settings SET value = '1' WHERE key = 'active_election_id'");
    }
  });

  test("no election at all answers Go's 404", async () => {
    // Every election archived and no setting: the public list is empty.
    await sql("UPDATE app_settings SET value = '' WHERE key = 'active_election_id'");
    const before = await sql<{ id: number; status: string }>("SELECT id, status::text AS status FROM elections ORDER BY id");
    await sql("UPDATE elections SET status = 'ARCHIVED'");
    try {
      const res = await get("/elections/current");
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ code: "ELECTION_NOT_FOUND", message: "Tidak ada pemilu yang sedang berlangsung." });
      expect(await (await get("/elections")).json()).toEqual([]);
    } finally {
      for (const r of before) await setStatus(r.id, r.status);
      await sql("UPDATE app_settings SET value = '1' WHERE key = 'active_election_id'");
    }
  });
});

describe(`caching policy of the public routes on ${testDb().engine}`, () => {
  const SHORT = "public, s-maxage=10, stale-while-revalidate=30";
  const MASTER = "public, s-maxage=300, stale-while-revalidate=600";
  const cases: [string, string][] = [
    ["/meta/faculties-programs", MASTER],
    ["/master/faculties", MASTER],
    ["/master/study-programs?faculty_id=1", MASTER],
    ["/master/lecturer-units", MASTER],
    ["/master/lecturer-positions?category=FUNGSIONAL", MASTER],
    ["/master/staff-units", MASTER],
    ["/master/staff-positions", MASTER],
    ["/elections", SHORT],
    ["/elections/current", SHORT],
    ["/elections/1/phases", SHORT],
    ["/elections/1/timeline", SHORT],
    ["/elections/1/candidates", SHORT],
    ["/elections/1/candidates/1", SHORT],
  ];

  test.each(cases)("%s: anonymous gets the short s-maxage policy; any credential gets private, no-store", async (p, policy) => {
    const anon = await get(p);
    expect(anon.status).toBe(200);
    expect(anon.headers.get("cache-control")).toBe(policy);
    const bearer = await get(p, { authorization: "Bearer x" });
    expect(bearer.status).toBe(200);
    expect(bearer.headers.get("cache-control")).toBe("private, no-store");
    const cookie = await get(p, { cookie: "theme=dark; pemira_access=x" });
    expect(cookie.headers.get("cache-control")).toBe("private, no-store");
  });

  test("errors are never cached", async () => {
    for (const p of ["/elections/999/phases", "/elections/abc/phases", "/elections/1/candidates/3", "/elections/1/candidates/999", "/elections/x/candidates", "/master/study-programs?faculty_id=x", "/elections/1/candidates/2/media/profile"]) {
      const r = await get(p);
      expect(r.status, p).toBeGreaterThanOrEqual(400);
      expect(r.headers.get("cache-control"), p).toBe("private, no-store");
    }
  });

  test("Go's error envelopes for malformed ids", async () => {
    expect(await (await get("/elections/abc/phases")).json()).toEqual({ code: "VALIDATION_ERROR", message: "electionID tidak valid." });
    expect(await (await get("/elections/0/candidates")).json()).toEqual({ code: "INVALID_REQUEST", message: "electionID tidak valid." });
    expect(await (await get("/elections/1/candidates/-1")).json()).toEqual({ code: "INVALID_REQUEST", message: "candidateID tidak valid." });
    expect(await (await get("/master/study-programs?faculty_id=x")).json()).toEqual({ code: "VALIDATION_ERROR", message: "Invalid faculty_id" });
  });
});

describe(`public candidates on ${testDb().engine}`, () => {
  test("pagination, search and the absence of any vote number, also for the ended election with votes", async () => {
    const p = (await (await get("/elections/1/candidates?limit=1&page=2")).json()) as { data: { items: { id: number }[]; pagination: unknown } };
    expect(p.data.items.map((i) => i.id)).toEqual([2]);
    expect(p.data.pagination).toEqual({ page: 2, limit: 1, total_items: 2, total_pages: 2 });
    const s = (await (await get("/elections/1/candidates?search=dua")).json()) as { data: { items: { id: number }[] } };
    expect(s.data.items.map((i) => i.id)).toEqual([2]);
    const bad = (await (await get("/elections/1/candidates?page=x&limit=0")).json()) as { data: { pagination: { page: number; limit: number } } };
    expect(bad.data.pagination).toMatchObject({ page: 1, limit: 10 });
    for (const path of ["/elections/6/candidates", "/elections/6/candidates/4", "/elections/6/candidates/5"]) {
      const text = await (await get(path)).text();
      expect(text, path).not.toMatch(/stats|total_votes|percentage|qr_code|vote/i);
    }
  });

  test("the total and the page come from one statement, so a publish in between cannot part them; also for an empty page", async () => {
    const original = pg.Client.prototype.query;
    const statements: string[] = [];
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      statements.push(typeof args[0] === "string" ? args[0] : (args[0] as { text: string }).text);
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof original;
    try {
      for (const [search, ids, total] of [
        ["", [1, 2], 2],
        ["?page=2", [], 2],
        ["?search=tidak-ada", [], 0],
      ] as const) {
        statements.length = 0;
        const { data } = (await (await get(`/elections/1/candidates${search}`)).json()) as { data: { items: { id: number }[]; pagination: { total_items: number } } };
        expect([data.items.map((i) => i.id), data.pagination.total_items]).toEqual([ids, total]);
        expect(statements).toHaveLength(1);
      }
    } finally {
      pg.Client.prototype.query = original;
    }
  });
});

describe(`candidate photo proxied from the media bucket on ${testDb().engine}`, () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001", "hex");

  beforeAll(async () => {
    await storage().upload("media", "candidates/1/profile/photo.png", png, "image/png", { upsert: true });
    await storage().upload("media", "candidates/3/profile/photo.png", png, "image/png", { upsert: true });
    await sql(`INSERT INTO candidate_media (id, candidate_id, slot, file_name, content_type, size_bytes, storage_path) VALUES
      ('00000000-0000-4000-8000-000000000001', 1, 'profile', 'photo.png', 'image/png', ${png.length}, 'candidates/1/profile/photo.png'),
      ('00000000-0000-4000-8000-000000000003', 3, 'profile', 'photo.png', 'image/png', ${png.length}, 'candidates/3/profile/photo.png'),
      ('00000000-0000-4000-8000-000000000002', 2, 'profile', 'missing.png', 'image/png', 10, 'candidates/2/profile/missing.png')`);
    await sql("UPDATE candidates SET photo_media_id = '00000000-0000-4000-8000-000000000001' WHERE id = 1");
  });

  test("a published candidate's photo: the stored bytes and type, public short cache, nosniff", async () => {
    const r = await get("/elections/1/candidates/1/media/profile?t=5");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/png");
    expect(r.headers.get("cache-control")).toBe("public, s-maxage=60, stale-while-revalidate=300");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await r.arrayBuffer()).equals(png)).toBe(true);
    const authed = await get("/elections/1/candidates/1/media/profile", { authorization: "Bearer x" });
    expect(authed.headers.get("cache-control")).toBe("private, no-store");
  });

  test("the candidate detail names the photo's media id", async () => {
    const d = (await (await get("/elections/1/candidates/1")).json()) as { data: { photo_media_id?: string } };
    expect(d.data.photo_media_id).toBe("00000000-0000-4000-8000-000000000001");
  });

  test("a draft candidate's photo, another election's path and a missing object are 404 like Go's", async () => {
    const draft = await get("/elections/1/candidates/3/media/profile");
    expect(draft.status).toBe(404);
    expect(await draft.json()).toEqual({ code: "NOT_FOUND", message: "Kandidat tidak ditemukan untuk pemilu ini." });
    const wrongElection = await get("/elections/6/candidates/1/media/profile");
    expect(wrongElection.status).toBe(404);
    const missing = await get("/elections/1/candidates/2/media/profile");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ code: "MEDIA_NOT_FOUND", message: "Foto profil tidak ditemukan." });
  });

  test("a non-image object in the profile slot is not served", async () => {
    await sql("UPDATE candidate_media SET content_type = 'application/pdf' WHERE candidate_id = 1");
    try {
      expect((await get("/elections/1/candidates/1/media/profile")).status).toBe(404);
    } finally {
      await sql("UPDATE candidate_media SET content_type = 'image/png' WHERE candidate_id = 1");
    }
  });
});
