/**
 * Time and memory of the roll export for 10,000 voters under Vercel Hobby's shape (plan step 26, ./container.ts).
 *
 *   node scripts/db/docker-pg.mjs -- node --conditions=react-server --import tsx tests/measure/roll-export.mts
 */
import { finish, LIMIT, measureResponse, runInContainer } from "./container";

const ROWS = 10_000;

if (process.argv.includes("--inside")) await inside();
else {
  await runInContainer("tests/measure/roll-export.mts", `
    INSERT INTO voters (nim, name, email, voter_type, faculty_code, faculty_name, study_program_code, study_program_name, cohort_year, semester)
      SELECT 'M' || lpad(i::text, 9, '0'), 'Pemilih Sintetis Bernama Panjang ' || md5(i::text), md5(i::text) || '@example.test', 'STUDENT', 'FT',
             'Fakultas Contoh Teknik', 'TI', 'Teknik Contoh Informatika', 2023, 5 FROM generate_series(1, ${ROWS}) i;
    INSERT INTO election_voters (election_id, voter_id, nim, status, voted_at) SELECT 2, id, nim, 'VERIFIED', now() FROM voters WHERE nim LIKE 'M%';
    INSERT INTO voter_status (election_id, voter_id, has_voted, voting_method, voted_at) SELECT 2, id, true, 'ONLINE', now() FROM voters WHERE nim LIKE 'M%';
    INSERT INTO user_accounts (username, full_name, role, voter_id, last_login_at) SELECT nim, name, 'STUDENT', id, now() FROM voters WHERE nim LIKE 'M%';`);
}

async function inside() {
  const { sessionCookie } = await import("../integration/support/session");
  const { GET } = await import("../../src/app/api/v1/admin/elections/[electionID]/voters/export/route");
  const cookie = await sessionCookie(1);
  const m = await measureResponse(() =>
    GET(new Request("http://localhost/api/v1/admin/elections/2/voters/export", { headers: { cookie } }), { params: Promise.resolve({ electionID: "2" }) }),
  );
  const { query } = await import("../../src/server/db");
  const rows = (await query<{ rows: string }>("SELECT metadata->>'rows' AS rows FROM admin_audit_log WHERE action = 'roll.export'")).rows[0].rows;
  finish({ rows, ...m.report }, rows === String(ROWS) && m.seconds < LIMIT.seconds && m.peak < LIMIT.bytes);
}
