/**
 * Time, memory and response size of issuing activation codes for 10,000 voters under Vercel Hobby's shape (plan step
 * 29, ./container.ts). The answer must also stay under Vercel's 4.5 MB, though it is streamed.
 *
 *   node scripts/db/docker-pg.mjs -- node --conditions=react-server --import tsx tests/measure/activation-codes.mts
 */
import { finish, LIMIT, measureResponse, runInContainer } from "./container";

const ROWS = 10_000;
const MAX_RESPONSE = 4_500_000;

if (process.argv.includes("--inside")) await inside();
else {
  await runInContainer("tests/measure/activation-codes.mts", `
    INSERT INTO voters (nim, name, voter_type) SELECT 'M' || lpad(i::text, 9, '0'), 'Pemilih Sintetis Bernama Panjang ' || md5(i::text), 'STUDENT' FROM generate_series(1, ${ROWS}) i;
    INSERT INTO election_voters (election_id, voter_id, nim) SELECT 2, id, nim FROM voters WHERE nim LIKE 'M%';
    INSERT INTO voter_status (election_id, voter_id) SELECT 2, id FROM voters WHERE nim LIKE 'M%';
    INSERT INTO user_accounts (username, full_name, role, voter_id) SELECT nim, name, 'STUDENT', id FROM voters WHERE nim LIKE 'M%';`);
}

async function inside() {
  const { sessionCookie } = await import("../integration/support/session");
  const { POST } = await import("../../src/app/api/v1/admin/elections/[electionID]/voters/activation-codes/route");
  const cookie = await sessionCookie(1);
  const m = await measureResponse(() =>
    POST(new Request("http://localhost/api/v1/admin/elections/2/voters/activation-codes", { method: "POST", headers: { cookie, origin: "http://localhost", "x-expected-account": "1" }, body: "{}" }), {
      params: Promise.resolve({ electionID: "2" }),
    }),
  );
  const { query } = await import("../../src/server/db");
  const codes = (await query<{ n: number }>("SELECT count(*) AS n FROM account_tokens")).rows[0].n;
  finish({ codes, ...m.report }, codes === ROWS && m.bytes < MAX_RESPONSE && m.seconds < LIMIT.seconds && m.peak < LIMIT.bytes);
}
