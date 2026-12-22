/** The roll workbook and the signature sheets (plan step 26), read back from the bytes a client receives. */
import { randomBytes } from "node:crypto";
import zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { readXlsxRows, unzip } from "../../e2e/support/xlsx";
import { testDb } from "../support/db";
import { dispatch } from "../support/dispatch";
import { loadTargetSeed } from "../support/seed";
import { sessionCookie } from "../support/session";
import { startStorageStub } from "../support/storage-stub";
import { enrolMany } from "../support/voting";

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const HEADERS = ["No", "NIM", "Nama", "Tipe", "Fakultas", "Program Studi", "Angkatan", "Semester", "Status Akademik", "Email", "Status DPT", "Metode Voting", "Sudah Memilih", "Waktu Memilih", "Login Terakhir", "Blacklist", "Tanda Tangan"];
let cookie: string;
let stub: Awaited<ReturnType<typeof startStorageStub>>;

const get = (path: string, as = cookie) => dispatch(`http://localhost/api/v1/admin/elections/${path}`, { headers: { cookie: as } });
async function sql(text: string, params: unknown[] = []) {
  const { query } = await import("@/server/db");
  return (await query(text, params)).rows;
}

const crc = (b: Buffer) => { const out = Buffer.alloc(4); out.writeUInt32BE(zlib.crc32(b)); return out; };
/** A real PNG of incompressible pixels, close to the 50 KB a signature may have. */
function noisePng(width = 128, height = 128): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, body, crc(body)]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.concat(Array.from({ length: height }, () => Buffer.concat([Buffer.from([0]), randomBytes(width * 3)])));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

beforeAll(async () => {
  stub = await startStorageStub();
  await loadTargetSeed();
  cookie = await sessionCookie(1);
});
afterAll(() => stub?.stop());

describe(`roll export on ${testDb().engine}`, () => {
  test("sheet, headers, column order and cell values as Go writes them, for the seeded election 6", async () => {
    // One minute either side of midnight UTC+7, which is 17:00 UTC.
    await sql("UPDATE election_voters SET voted_at = '2026-03-09T16:59:30Z' WHERE election_id = 6 AND voter_id = 1");
    await sql("UPDATE election_voters SET voted_at = '2026-03-09T17:00:30Z' WHERE election_id = 6 AND voter_id = 3");
    await sql("UPDATE election_voters SET voted_at = '2026-12-31T17:00:00Z', updated_at = now() WHERE election_id = 6 AND voter_id = 6");
    await sql("UPDATE user_accounts SET last_login_at = '2026-03-01T03:04:05Z' WHERE id = 3");
    await sql("UPDATE voter_status SET digital_signature_path = '6/a.png' WHERE election_id = 6 AND voter_id = 1");
    await sql("UPDATE voter_status SET is_eligible = false WHERE election_id = 6 AND voter_id = 3");
    const res = await get("6/voters/export");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(XLSX);
    expect(res.headers.get("content-length")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="DPT_Election_6_\d{8}_\d{6}\.xlsx"$/);
    const file = Buffer.from(await res.arrayBuffer());
    expect(unzip(file).get("xl/workbook.xml")!.toString()).toContain('<sheet name="DPT"');
    expect([...unzip(file).keys()].some((k) => k.startsWith("xl/media"))).toBe(false);
    const [header, ...rows] = readXlsxRows(file);
    expect(header).toEqual(HEADERS);
    const byNim = Object.fromEntries(rows.map((r) => [r[1], r.slice(2)]));
    expect(rows.map((r) => r[0])).toEqual(["1", "2", "3"]);
    expect(byNim).toEqual({
      "2000000001": ["Mahasiswa Contoh Satu", "STUDENT", "Fakultas Contoh Teknik", "Teknik Contoh Informatika", "2022", "5", "ACTIVE", "2000000001@example.test", "VERIFIED", "ONLINE", "Sudah", "09/03/2026 23:59", "01/03/2026 10:04", "Tidak", "Ya"],
      "9000000001": ["Dosen Contoh", "LECTURER", "Fakultas Contoh Teknik", "", "0", "0", "ACTIVE", "dosen1@example.test", "BLOCKED", "ONLINE", "Sudah", "10/03/2026 00:00", "", "Ya", "Tidak"],
      "8000000001": ["Staf Contoh", "STAFF", "Biro Contoh Umum", "", "0", "0", "ACTIVE", "staf1@example.test", "VERIFIED", "TPS", "Sudah", "01/01/2027 00:00", "", "Tidak", "Tidak"],
    });
    expect(await sql("SELECT actor_account_id, entity_id, metadata FROM admin_audit_log WHERE action = 'roll.export'")).toEqual([
      { actor_account_id: 1, entity_id: "6", metadata: { rows: 3, filters: [] } },
    ]);
  });

  test("a formula-like name stays text, an identifier keeps its zeros, other scripts survive", async () => {
    const people: [string, string][] = [
      ["0012300045", '=HYPERLINK("http://x","klik")'], ["0000000001", "+62 @SUM(A1)"], ["0000000002", "Nur ‘Aisyah Ñuñez 李雷 & <b> \u0007 😀"], ["0000000003", "_x0041_ Bukan Escape"],
    ];
    const { withTx } = await import("@/server/db");
    const { enrolVoters } = await import("@/server/enrol");
    const { lockElectionKeyShare, lockRoll } = await import("@/server/locks");
    await withTx(async (tx) => {
      await lockRoll(tx, 2);
      await lockElectionKeyShare(tx, 2);
      await enrolVoters(tx, 2, people.map(([nim, name]) => ({ nim, name, voterType: "STUDENT" as const })), { existing: "update" });
    });
    const file = Buffer.from(await (await get("2/voters/export")).arrayBuffer());
    const sheet = unzip(file).get("xl/worksheets/sheet1.xml")!.toString("utf8");
    expect(sheet).not.toContain("<f>");
    expect(sheet).toMatch(/<c r="B\d+" t="inlineStr"><is><t xml:space="preserve">0012300045<\/t>/);
    const names = Object.fromEntries(readXlsxRows(file).slice(1).map((r) => [r[1], r[2]]));
    // OOXML's own escapes for what XML cannot hold, undone by a spreadsheet when it opens the file.
    expect(names).toEqual({ ...Object.fromEntries(people), "0000000002": "Nur ‘Aisyah Ñuñez 李雷 & <b> _x0007_ 😀", "0000000003": "_x005F_x0041_ Bukan Escape" });
  });

  test("the filters of the list apply; no such election and a bad id are refused without an audit row", async () => {
    const rows = readXlsxRows(Buffer.from(await (await get("1/voters/export?voter_type=STAFF")).arrayBuffer()));
    expect(rows.slice(1).map((r) => r[1])).toEqual(["8000000001"]);
    const audits = () => sql("SELECT count(*) AS n FROM admin_audit_log");
    const before = await audits();
    expect((await get("9999/voters/export")).status).toBe(404);
    expect(await (await get("x/voters/export")).json()).toMatchObject({ code: "INVALID_REQUEST" });
    expect((await get("1/voters/export?status=NOPE")).status).toBe(400);
    expect(await audits()).toEqual(before);
  });

  test("more rows than a page of the list (Go stops at 100)", async () => {
    await enrolMany(250);
    const rows = readXlsxRows(Buffer.from(await (await get("1/voters/export")).arrayBuffer()));
    expect(rows).toHaveLength(1 + 7 + 250);
    expect(new Set(rows.slice(1).map((r) => r[1])).size).toBe(257);
  });
});

describe("signature sheets", () => {
  const SIGNED = 200;
  let images: Buffer[];
  let voters: { voterId: number }[];

  beforeAll(async () => {
    const { storage } = await import("@/server/storage");
    voters = (await sql("SELECT voter_id FROM election_voters WHERE election_id = 1 AND nim LIKE 'S22%' ORDER BY nim LIMIT 201")).map((r) => ({ voterId: r.voter_id as number }));
    expect(voters).toHaveLength(201);
    images = Array.from({ length: SIGNED }, () => noisePng());
    expect(Math.max(...images.map((b) => b.length))).toBeLessThanOrEqual(50 * 1024);
    for (let i = 0; i < SIGNED; i++) await storage().upload("signatures", `1/s${i}.png`, images[i], "image/png");
    for (const [i, v] of voters.slice(0, SIGNED).entries()) {
      await sql("UPDATE voter_status SET has_voted = true, voted_at = now(), voting_method = 'ONLINE', digital_signature_path = $2 WHERE election_id = 1 AND voter_id = $1", [v.voterId, `1/s${i}.png`]);
    }
    await sql("UPDATE voters SET faculty_code = 'FT' WHERE id = ANY($1::bigint[])", [voters.map((v) => v.voterId)]);
    await sql("UPDATE election_voters SET tps_id = 1 WHERE election_id = 1 AND voter_id = ANY($1::bigint[])", [voters.map((v) => v.voterId)]);
  });

  test("200 voters: every image embedded, streamed in chunks, over 4.5 MB", async () => {
    const res = await get("1/voters/signatures/export?tps_id=1");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(XLSX);
    expect(res.headers.get("content-length")).toBeNull();
    const chunks: Uint8Array[] = [];
    for (const reader = res.body!.getReader(); ; ) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const file = Buffer.concat(chunks);
    expect(file.length).toBeGreaterThan(4.5 * 1024 * 1024);
    expect(chunks.length).toBeGreaterThan(SIGNED);
    // Delivered as it is made: no chunk is more than about one image.
    expect(Math.max(...chunks.map((c) => c.length))).toBeLessThan(200 * 1024);
    const entries = unzip(file);
    for (let i = 0; i < SIGNED; i++) expect(entries.get(`xl/media/image${i + 1}.png`)!.equals(images[i]), `image ${i + 1}`).toBe(true);
    const drawing = entries.get("xl/drawings/drawing1.xml")!.toString();
    expect(drawing.match(/<xdr:oneCellAnchor>/g)).toHaveLength(SIGNED);
    const rows = readXlsxRows(file);
    expect(rows).toHaveLength(SIGNED + 1);
    expect(rows[0]).toEqual(["No", "NIM", "Nama", "Tipe", "Fakultas", "Program Studi", "Metode", "Waktu Memilih", "Tanda Tangan"]);
    expect(await sql("SELECT entity_id, metadata FROM admin_audit_log WHERE action = 'roll.signatures_export'")).toEqual([{ entity_id: "1", metadata: { rows: 200, tps_id: 1 } }]);
  });

  test("one voter's image, without naming its object", async () => {
    const [{ id }] = await sql("SELECT id FROM election_voters WHERE election_id = 1 AND voter_id = $1", [voters[0].voterId]);
    const detail = await (await get(`1/voters/${id}`)).json();
    expect(detail.status.digital_signature_url).toBe(`/api/v1/admin/elections/1/voters/${id}/signature`);
    const res = await get(`1/voters/${id}/signature`);
    expect([res.status, res.headers.get("content-type"), res.headers.get("cache-control")]).toEqual([200, "image/png", "private, no-store"]);
    expect(Buffer.from(await res.arrayBuffer()).equals(images[0])).toBe(true);
    const [{ id: unsigned }] = await sql("SELECT id FROM election_voters WHERE election_id = 1 AND voter_id = 5");
    expect((await get(`1/voters/${unsigned}/signature`)).status).toBe(404);
    // Only the image that was served is on record, without its path.
    expect(await sql("SELECT entity_type, entity_id, metadata FROM admin_audit_log WHERE action = 'voter.signature_view'")).toEqual([
      { entity_type: "voter", entity_id: String(voters[0].voterId), metadata: { election_id: 1 } },
    ]);
  });

  test("more than 200 voters are refused, and served in parts; a missing file is noted", async () => {
    await sql("UPDATE voter_status SET has_voted = true, voted_at = now(), voting_method = 'ONLINE', digital_signature_path = '1/none.png' WHERE election_id = 1 AND voter_id = $1", [voters[200].voterId]);
    const refused = await get("1/voters/signatures/export?faculty_code=FT");
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ code: "SHEET_TOO_LARGE", details: { total: 201, limit: 200, parts: 2 } });
    const rows = readXlsxRows(Buffer.from(await (await get("1/voters/signatures/export?faculty_code=FT&part=2")).arrayBuffer()));
    expect(rows).toHaveLength(2);
    expect(rows[1][8]).toBe("Berkas tidak tersedia");
    expect((await get("1/voters/signatures/export?faculty_code=FT&part=3")).status).toBe(404);
  });

  test("one group per request, of this election", async () => {
    for (const q of ["", "?tps_id=1&faculty_code=FT", "?tps_id=x", "?tps_id=1&part=0"]) expect((await get(`1/voters/signatures/export${q}`)).status, q).toBe(400);
    expect((await get("1/voters/signatures/export?tps_id=3")).status).toBe(404);
  });
});
