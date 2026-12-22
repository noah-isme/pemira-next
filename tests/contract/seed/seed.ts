/**
 * Synthetic seed for the golden contract harness (plan step 3).
 *
 *   DATABASE_URL=postgres://... pnpm exec tsx tests/contract/seed/seed.ts [--print]
 *
 * Loads on top of db/baseline/schema.sql (empty database). Contains NO real data:
 * names are invented, NIMs use the fake range 2000000001.., NIDN 9000000001..,
 * NIP 8000000001.., emails use example.test.
 *
 * All seeded accounts share the local-only fixture password `local-dev-only`
 * (bcrypt cost 12, same hash as db/baseline/seed.sql). Throwaway local DBs only.
 *
 * Dates: see fixtures.ts. Every date is computed from the seeding moment.
 */
import { execFileSync } from "node:child_process";
import { DAY_MS, FIXTURE_ELECTIONS, PHASE_COLUMNS, phaseWindows } from "./fixtures";

export const FIXTURE_PASSWORD = "local-dev-only";
const HASH = "$2a$12$3ZwAviyTqXcZwULRO45VvOmTlYZfXCJXZidPPDCzB4t6ud6rWw4Ja";
/** Election year is a constant so it never depends on the date of seeding. */
export const FIXTURE_YEAR = 2026;

const q = (v: string | null) => (v === null ? "NULL" : `'${v.replace(/'/g, "''")}'`);
const ts = (d: Date) => `'${d.toISOString()}'::timestamptz`;

export function buildSeedSql(now: Date): string {
  const L: string[] = [];
  L.push("\\set ON_ERROR_STOP on", "BEGIN;", "SET LOCAL search_path = myschema, public;");
  L.push(`-- contract seed, seeded_at=${now.toISOString()}`);

  // Master data
  L.push(`INSERT INTO faculties (id, code, name) VALUES (1,'FT','Fakultas Contoh Teknik'),(2,'FEB','Fakultas Contoh Ekonomi');
INSERT INTO study_programs (id, faculty_id, code, name, level) VALUES
  (1,1,'TI','Teknik Contoh Informatika','S1'),(2,2,'MJ','Manajemen Contoh','S1'),(3,1,'SI','Sistem Contoh Informasi','S1');
INSERT INTO lecturer_units (id, code, name) VALUES (1,'FT','Fakultas Contoh Teknik');
INSERT INTO lecturer_positions (id, category, code, name) VALUES (1,'FUNGSIONAL','LEKTOR','Lektor'),(2,'STRUKTURAL','KAPRODI','Ketua Program Studi');
INSERT INTO staff_units (id, code, name) VALUES (1,'BAU','Biro Contoh Umum');
INSERT INTO staff_positions (id, code, name) VALUES (1,'STAF','Staf');`);

  // Elections: one per phase
  for (const e of FIXTURE_ELECTIONS) {
    const cols = ["id", "code", "name", "year", "status", "online_enabled", "tps_enabled", "slug", "academic_year", "current_phase"];
    const vals = [String(e.id), q(e.code), q(e.name), String(FIXTURE_YEAR), q(e.status), "true", "true", q(e.slug), q("2026/2027"), q(e.currentPhase)];
    for (const w of phaseWindows(now, e.phaseIndex)) {
      const [s, en] = PHASE_COLUMNS[w.key];
      cols.push(s, en);
      vals.push(ts(w.start), ts(w.end));
    }
    L.push(`INSERT INTO elections (${cols.join(", ")}) VALUES (${vals.join(", ")});`);
  }
  L.push(`INSERT INTO app_settings (key, value, description) VALUES
  ('active_election_id','1','ID election yang aktif saat ini untuk admin dashboard'),
  ('default_election_id','1','ID election default untuk voter');`);

  // Candidates: election 1 (voting) and election 6 (recap, with votes)
  L.push(`INSERT INTO candidates (id, election_id, number, name, photo_url, vision, status, short_bio, faculty_name, study_program_name, cohort_year, missions) VALUES
  (1,1,1,'Calon Satu - Wakil Satu','local-fixture/candidates/1.png','Visi contoh satu','PUBLISHED','Bio contoh','Fakultas Contoh Teknik','Teknik Contoh Informatika',2022,'["Misi contoh A"]'),
  (2,1,2,'Calon Dua - Wakil Dua','local-fixture/candidates/2.png','Visi contoh dua','PUBLISHED','Bio contoh','Fakultas Contoh Ekonomi','Manajemen Contoh',2022,'["Misi contoh B"]'),
  (3,1,3,'Calon Tiga (draf)','local-fixture/candidates/3.png','Visi contoh tiga','DRAFT','Bio contoh','Fakultas Contoh Teknik','Sistem Contoh Informasi',2023,'["Misi contoh C"]'),
  (4,6,1,'Calon Rekap Satu','local-fixture/candidates/4.png','Visi rekap satu','PUBLISHED','Bio contoh','Fakultas Contoh Teknik','Teknik Contoh Informatika',2021,'["Misi rekap A"]'),
  (5,6,2,'Calon Rekap Dua','local-fixture/candidates/5.png','Visi rekap dua','PUBLISHED','Bio contoh','Fakultas Contoh Ekonomi','Manajemen Contoh',2021,'["Misi rekap B"]');`);

  // TPS: two in election 1, one in election 6. voting_date is the voting day of the fixture.
  const votingDay1 = new Date(now.getTime()).toISOString().slice(0, 10);
  const votingDay6 = new Date(now.getTime() - 10 * DAY_MS).toISOString().slice(0, 10);
  L.push(`INSERT INTO tps (id, election_id, code, name, location, status, voting_date, open_time, close_time, capacity_estimate, pic_name, pic_phone) VALUES
  (1,1,'TPS-01','TPS Contoh 1','Gedung Contoh A','ACTIVE','${votingDay1}','07:00','17:00',500,'Petugas Contoh','080000000000'),
  (2,1,'TPS-02','TPS Contoh 2','Gedung Contoh B','ACTIVE','${votingDay1}','07:00','17:00',300,'Petugas Contoh Dua','080000000001'),
  (3,6,'TPS-R1','TPS Rekap 1','Gedung Contoh C','CLOSED','${votingDay6}','07:00','17:00',200,'Petugas Rekap','080000000002');
INSERT INTO tps_qr (id, tps_id, qr_token, is_active) VALUES (1,1,'fixture-tps-qr-0001',true),(2,2,'fixture-tps-qr-0002',true);`);

  // Identities
  L.push(`INSERT INTO students (id, nim, name, faculty_code, program_code, cohort_year, class_label) VALUES
  (1,'2000000001','Mahasiswa Contoh Satu','FT','TI',2022,'A'),
  (2,'2000000002','Mahasiswa Contoh Dua','FEB','MJ',2023,'B'),
  (3,'2000000004','Mahasiswa Contoh Empat','FT','SI',2022,'A'),
  (4,'2000000005','Mahasiswa Contoh Lima','FEB','MJ',2024,'C'),
  (5,'2000000007','Mahasiswa Contoh Tujuh','FT','TI',2023,'B');
INSERT INTO lecturers (id, nidn, name, email, faculty_code, faculty_name, unit_id, position_id)
VALUES (1,'9000000001','Dosen Contoh','dosen1@example.test','FT','Fakultas Contoh Teknik',1,1);
INSERT INTO staff_members (id, nip, name, email, unit_code, unit_name, "position", unit_id, position_id)
VALUES (1,'8000000001','Staf Contoh','staf1@example.test','BAU','Biro Contoh Umum','Staf',1,1);`);

  L.push(`INSERT INTO voters (id, nim, name, email, faculty_code, faculty_name, study_program_code, study_program_name,
                    cohort_year, class_label, academic_status, voter_type, voting_method, student_id, lecturer_id, staff_id, semester) VALUES
  (1,'2000000001','Mahasiswa Contoh Satu','2000000001@example.test','FT','Fakultas Contoh Teknik','TI','Teknik Contoh Informatika',2022,'A','ACTIVE','STUDENT','ONLINE',1,NULL,NULL,5),
  (2,'2000000002','Mahasiswa Contoh Dua','2000000002@example.test','FEB','Fakultas Contoh Ekonomi','MJ','Manajemen Contoh',2023,'B','ACTIVE','STUDENT','TPS',2,NULL,NULL,3),
  (3,'9000000001','Dosen Contoh','dosen1@example.test','FT','Fakultas Contoh Teknik',NULL,NULL,NULL,NULL,'ACTIVE','LECTURER','ONLINE',NULL,1,NULL,NULL),
  (4,'2000000004','Mahasiswa Contoh Empat','2000000004@example.test','FT','Fakultas Contoh Teknik','SI','Sistem Contoh Informasi',2022,'A','ACTIVE','STUDENT','ONLINE',3,NULL,NULL,5),
  (5,'2000000005','Mahasiswa Contoh Lima','2000000005@example.test','FEB','Fakultas Contoh Ekonomi','MJ','Manajemen Contoh',2024,'C','ACTIVE','STUDENT','ONLINE',4,NULL,NULL,1),
  (6,'8000000001','Staf Contoh','staf1@example.test','BAU','Biro Contoh Umum',NULL,NULL,NULL,NULL,'ACTIVE','STAFF','ONLINE',NULL,NULL,1,NULL),
  (7,'2000000007','Mahasiswa Contoh Tujuh','2000000007@example.test','FT','Fakultas Contoh Teknik','TI','Teknik Contoh Informatika',2023,'B','ACTIVE','STUDENT','TPS',5,NULL,NULL,3);`);

  // Enrolment: everyone in election 1; voters 1, 3, 6 also in election 6 (they voted there).
  L.push(`INSERT INTO election_voters (election_id, voter_id, nim, status, voting_method, tps_id) VALUES
  (1,1,'2000000001','VERIFIED','ONLINE',NULL),
  (1,2,'2000000002','VERIFIED','TPS',1),
  (1,3,'9000000001','VERIFIED','ONLINE',NULL),
  (1,4,'2000000004','VERIFIED','ONLINE',NULL),
  (1,5,'2000000005','PENDING','ONLINE',NULL),
  (1,6,'8000000001','VERIFIED','ONLINE',NULL),
  (1,7,'2000000007','VERIFIED','TPS',1),
  (6,1,'2000000001','VOTED','ONLINE',NULL),
  (6,3,'9000000001','VOTED','ONLINE',NULL),
  (6,6,'8000000001','VOTED','TPS',3);
INSERT INTO voter_status (election_id, voter_id, is_eligible, has_voted, preferred_method, voting_method, tps_id, voted_at, vote_token_hash) VALUES
  (1,1,true,false,'ONLINE',NULL,NULL,NULL,NULL),
  (1,2,true,false,'TPS',NULL,1,NULL,NULL),
  (1,3,true,false,'ONLINE',NULL,NULL,NULL,NULL),
  (1,4,true,false,'ONLINE',NULL,NULL,NULL,NULL),
  (1,5,true,false,'ONLINE',NULL,NULL,NULL,NULL),
  (1,6,true,false,'ONLINE',NULL,NULL,NULL,NULL),
  (1,7,true,false,'TPS',NULL,1,NULL,NULL),
  (6,1,true,true,'ONLINE','ONLINE',NULL,${ts(new Date(now.getTime() - 10 * DAY_MS))},'vt_f1x7ur3000000000000001'),
  (6,3,true,true,'ONLINE','ONLINE',NULL,${ts(new Date(now.getTime() - 10 * DAY_MS + 3_600_000))},'vt_f1x7ur3000000000000002'),
  (6,6,true,true,'TPS','TPS',3,${ts(new Date(now.getTime() - 10 * DAY_MS + 7_200_000))},'vt_f1x7ur3000000000000003');`);

  // Past votes in election 6 (recap), so live-count and results have numbers.
  const c1 = ts(new Date(now.getTime() - 10 * DAY_MS));
  const c2 = ts(new Date(now.getTime() - 10 * DAY_MS + 3_600_000));
  const c3 = ts(new Date(now.getTime() - 10 * DAY_MS + 7_200_000));
  L.push(`INSERT INTO vote_tokens (election_id, voter_id, token_hash, method, tps_id, issued_at, used_at) VALUES
  (6,1,'vt_f1x7ur3000000000000001','ONLINE',NULL,${c1},${c1}),
  (6,3,'vt_f1x7ur3000000000000002','ONLINE',NULL,${c2},${c2}),
  (6,6,'vt_f1x7ur3000000000000003','TPS',3,${c3},${c3});
INSERT INTO votes (election_id, candidate_id, token_hash, channel, tps_id, cast_at) VALUES
  (6,4,'vt_f1x7ur3000000000000001','ONLINE',NULL,${c1}),
  (6,4,'vt_f1x7ur3000000000000002','ONLINE',NULL,${c2}),
  (6,5,'vt_f1x7ur3000000000000003','TPS',3,${c3});
INSERT INTO vote_stats (election_id, candidate_id, total_votes, updated_at) VALUES (6,4,2,${c2}),(6,5,1,${c3});`);

  // Accounts (password for all: local-dev-only)
  L.push(`INSERT INTO user_accounts (id, username, email, password_hash, full_name, role, is_active, voter_id, tps_id, lecturer_id, staff_id) VALUES
  (1,'admin.fixture','admin@example.test',${q(HASH)},'Admin Fixture','ADMIN',true,NULL,NULL,NULL,NULL),
  (2,'operator.tps1','operator1@example.test',${q(HASH)},'Operator TPS Satu','TPS_OPERATOR',true,NULL,1,NULL,NULL),
  (3,'2000000001','2000000001@example.test',${q(HASH)},'Mahasiswa Contoh Satu','STUDENT',true,1,NULL,NULL,NULL),
  (4,'2000000002','2000000002@example.test',${q(HASH)},'Mahasiswa Contoh Dua','STUDENT',true,2,NULL,NULL,NULL),
  (5,'9000000001','dosen1@example.test',${q(HASH)},'Dosen Contoh','LECTURER',true,3,NULL,1,NULL),
  (6,'2000000004','2000000004@example.test',${q(HASH)},'Mahasiswa Contoh Empat','STUDENT',true,4,NULL,NULL,NULL),
  (7,'8000000001','staf1@example.test',${q(HASH)},'Staf Contoh','STAFF',true,6,NULL,NULL,1),
  (8,'superadmin.fixture','superadmin@example.test',${q(HASH)},'Super Admin Fixture','SUPER_ADMIN',true,NULL,NULL,NULL,NULL);`);

  // Generated ids start at 1000 (normalizer keeps ids < 1000 verbatim).
  // Every serial/identity sequence in the two schemas starts at 1000.
  L.push(`DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relkind = 'S' AND n.nspname IN ('public','myschema') LOOP
    EXECUTE format('SELECT setval(%L, GREATEST(1000, (SELECT last_value FROM %I.%I)), %s)', r.nspname || '.' || r.relname,
                   r.nspname, r.relname, 'false');
  END LOOP; END $$;`);
  L.push("COMMIT;");
  return L.join("\n") + "\n";
}

function main() {
  const now = new Date();
  const sql = buildSeedSql(now);
  if (process.argv.includes("--print")) {
    process.stdout.write(sql);
    return;
  }
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");
  if (/supabase|pooler\.|:6543\b/i.test(url)) throw new Error("refusing to seed a non-local database");
  execFileSync("psql", [url, "-q", "-v", "ON_ERROR_STOP=1"], { input: sql, stdio: ["pipe", "inherit", "inherit"] });
  process.stdout.write(`seeded at ${now.toISOString()}\n`);
}

if (process.argv[1] && /seed\.ts$/.test(process.argv[1])) main();
