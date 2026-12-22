/**
 * TARGET seed (plan step 13): the entities of the oracle seed (`seed.ts`), with the same ids, on the target
 * schema (`db/migrations/`), so golden comparisons line up. Loaded by `pnpm db:seed` (scripts/db/seed.mjs runs
 * the SQL in one transaction), by the Next-mode e2e stack and by integration tests (`loadTargetSeed`).
 *
 * Differences from the oracle seed, all forced by the target schema (docs/parity/schema-target-diff.md):
 * - everything in `public` (C1); no `search_path` preamble, no psql meta-commands, no BEGIN/COMMIT;
 * - no `vote_tokens`, no `vote_stats` (C4), no `voter_status.preferred_method` / `vote_token_hash`,
 *   no `voters.voting_method` (C14); the preference lives only in `election_voters.voting_method`;
 * - a voter who has not voted has no `voter_status.voting_method`/`tps_id` (C15 checks); the oracle's TPS
 *   assignment of voters 2 and 7 stays in `election_voters.tps_id` (planning only);
 * - `election_voters.status` VOTED does not exist (C14): election 6's voters are VERIFIED, their vote is
 *   `voter_status.has_voted` (and the voter-side copy `election_voters.voted_at`);
 * - `votes` rows (election 6) have a uuid id, a ballot id `bl_<32 hex>` that shares nothing with the voter
 *   side, and `cast_at` = the UTC+7 midnight of their day (C3); the election stays unsealed, so it is the
 *   "ended but unsealed" election of the route sweep;
 * - `tps_qr.secret` (at least 26 characters) replaces `qr_token`;
 * - accounts are hashed with the app's password module (scrypt) instead of bcrypt, and are already activated
 *   (`activated_at`). Same eight accounts as the oracle seed (voters 5 and 7 have none there either).
 * Every date is relative to `now`, as in the oracle seed (fixtures.ts), so the two seeds agree on phases.
 */
import { hashPassword } from "../../../src/server/auth/password";
import { jakartaMidnight } from "../../../src/server/clock";
import { DAY_MS, FIXTURE_ELECTIONS, PHASE_COLUMNS, phaseWindows } from "./fixtures";
import { FIXTURE_PASSWORD, FIXTURE_YEAR } from "./seed";

export { FIXTURE_PASSWORD };

/** Ids the route sweep and the e2e/integration suites rely on. */
export const TARGET_SEED = {
  /** VOTING_OPEN, in the middle of its voting window, no votes. */
  openElectionId: 1,
  /** RECAP: voting ended 5 days ago, three votes cast, not sealed. */
  endedUnsealedElectionId: 6,
  candidates: { 1: [1, 2, 3], 6: [4, 5] } as Record<number, number[]>,
  tps: { 1: [1, 2], 6: [3] } as Record<number, number[]>,
  voters: { 1: [1, 2, 3, 4, 5, 6, 7], 6: [1, 3, 6] } as Record<number, number[]>,
  /** One seeded account per role (username = identifier for voters). */
  accounts: {
    ADMIN: { id: 1, username: "admin.fixture" },
    TPS_OPERATOR: { id: 2, username: "operator.tps1", tpsId: 1 },
    STUDENT: { id: 3, username: "2000000001", voterId: 1 },
    LECTURER: { id: 5, username: "9000000001", voterId: 3, lecturerId: 1 },
    STAFF: { id: 7, username: "8000000001", voterId: 6, staffId: 1 },
    SUPER_ADMIN: { id: 8, username: "superadmin.fixture" },
  },
} as const;

const q = (v: string | null) => (v === null ? "NULL" : `'${v.replace(/'/g, "''")}'`);
const ts = (d: Date) => `'${d.toISOString()}'::timestamptz`;

export async function buildTargetSeedSql(now: Date): Promise<string> {
  const hash = await hashPassword(FIXTURE_PASSWORD);
  const L: string[] = [`-- target seed, seeded_at=${now.toISOString()}`];

  // Master data (same as the oracle seed)
  L.push(`INSERT INTO public.faculties (id, code, name) VALUES (1,'FT','Fakultas Contoh Teknik'),(2,'FEB','Fakultas Contoh Ekonomi');
INSERT INTO public.study_programs (id, faculty_id, code, name, level) VALUES
  (1,1,'TI','Teknik Contoh Informatika','S1'),(2,2,'MJ','Manajemen Contoh','S1'),(3,1,'SI','Sistem Contoh Informasi','S1');
INSERT INTO public.lecturer_units (id, code, name) VALUES (1,'FT','Fakultas Contoh Teknik');
INSERT INTO public.lecturer_positions (id, category, code, name) VALUES (1,'FUNGSIONAL','LEKTOR','Lektor'),(2,'STRUKTURAL','KAPRODI','Ketua Program Studi');
INSERT INTO public.staff_units (id, code, name) VALUES (1,'BAU','Biro Contoh Umum');
INSERT INTO public.staff_positions (id, code, name) VALUES (1,'STAF','Staf');`);

  // Elections: one per phase (same columns and values as the oracle seed)
  for (const e of FIXTURE_ELECTIONS) {
    const cols = ["id", "code", "name", "year", "status", "online_enabled", "tps_enabled", "slug", "academic_year", "current_phase"];
    const vals = [String(e.id), q(e.code), q(e.name), String(FIXTURE_YEAR), q(e.status), "true", "true", q(e.slug), q("2026/2027"), q(e.currentPhase)];
    for (const w of phaseWindows(now, e.phaseIndex)) {
      const [s, en] = PHASE_COLUMNS[w.key];
      cols.push(s, en);
      vals.push(ts(w.start), ts(w.end));
    }
    L.push(`INSERT INTO public.elections (${cols.join(", ")}) VALUES (${vals.join(", ")});`);
  }
  L.push(`INSERT INTO public.app_settings (key, value, description) VALUES
  ('active_election_id','1','ID election yang aktif saat ini untuk admin dashboard'),
  ('default_election_id','1','ID election default untuk voter');`);

  L.push(`INSERT INTO public.candidates (id, election_id, number, name, photo_url, vision, status, short_bio, faculty_name, study_program_name, cohort_year, missions) VALUES
  (1,1,1,'Calon Satu - Wakil Satu','local-fixture/candidates/1.png','Visi contoh satu','PUBLISHED','Bio contoh','Fakultas Contoh Teknik','Teknik Contoh Informatika',2022,'["Misi contoh A"]'),
  (2,1,2,'Calon Dua - Wakil Dua','local-fixture/candidates/2.png','Visi contoh dua','PUBLISHED','Bio contoh','Fakultas Contoh Ekonomi','Manajemen Contoh',2022,'["Misi contoh B"]'),
  (3,1,3,'Calon Tiga (draf)','local-fixture/candidates/3.png','Visi contoh tiga','DRAFT','Bio contoh','Fakultas Contoh Teknik','Sistem Contoh Informasi',2023,'["Misi contoh C"]'),
  (4,6,1,'Calon Rekap Satu','local-fixture/candidates/4.png','Visi rekap satu','PUBLISHED','Bio contoh','Fakultas Contoh Teknik','Teknik Contoh Informatika',2021,'["Misi rekap A"]'),
  (5,6,2,'Calon Rekap Dua','local-fixture/candidates/5.png','Visi rekap dua','PUBLISHED','Bio contoh','Fakultas Contoh Ekonomi','Manajemen Contoh',2021,'["Misi rekap B"]');`);

  const votingDay1 = new Date(now.getTime()).toISOString().slice(0, 10);
  const votingDay6 = new Date(now.getTime() - 10 * DAY_MS).toISOString().slice(0, 10);
  L.push(`INSERT INTO public.tps (id, election_id, code, name, location, status, voting_date, open_time, close_time, capacity_estimate, pic_name, pic_phone) VALUES
  (1,1,'TPS-01','TPS Contoh 1','Gedung Contoh A','ACTIVE','${votingDay1}','07:00','17:00',500,'Petugas Contoh','080000000000'),
  (2,1,'TPS-02','TPS Contoh 2','Gedung Contoh B','ACTIVE','${votingDay1}','07:00','17:00',300,'Petugas Contoh Dua','080000000001'),
  (3,6,'TPS-R1','TPS Rekap 1','Gedung Contoh C','CLOSED','${votingDay6}','07:00','17:00',200,'Petugas Rekap','080000000002');
INSERT INTO public.tps_qr (id, tps_id, secret, is_active) VALUES
  (1,1,'fixture-tps-qr-secret-0000000001',true),(2,2,'fixture-tps-qr-secret-0000000002',true);`);

  L.push(`INSERT INTO public.students (id, nim, name, faculty_code, program_code, cohort_year, class_label) VALUES
  (1,'2000000001','Mahasiswa Contoh Satu','FT','TI',2022,'A'),
  (2,'2000000002','Mahasiswa Contoh Dua','FEB','MJ',2023,'B'),
  (3,'2000000004','Mahasiswa Contoh Empat','FT','SI',2022,'A'),
  (4,'2000000005','Mahasiswa Contoh Lima','FEB','MJ',2024,'C'),
  (5,'2000000007','Mahasiswa Contoh Tujuh','FT','TI',2023,'B');
INSERT INTO public.lecturers (id, nidn, name, email, faculty_code, faculty_name, unit_id, position_id)
VALUES (1,'9000000001','Dosen Contoh','dosen1@example.test','FT','Fakultas Contoh Teknik',1,1);
INSERT INTO public.staff_members (id, nip, name, email, unit_code, unit_name, "position", unit_id, position_id)
VALUES (1,'8000000001','Staf Contoh','staf1@example.test','BAU','Biro Contoh Umum','Staf',1,1);`);

  L.push(`INSERT INTO public.voters (id, nim, name, email, faculty_code, faculty_name, study_program_code, study_program_name,
                    cohort_year, class_label, academic_status, voter_type, student_id, lecturer_id, staff_id, semester) VALUES
  (1,'2000000001','Mahasiswa Contoh Satu','2000000001@example.test','FT','Fakultas Contoh Teknik','TI','Teknik Contoh Informatika',2022,'A','ACTIVE','STUDENT',1,NULL,NULL,5),
  (2,'2000000002','Mahasiswa Contoh Dua','2000000002@example.test','FEB','Fakultas Contoh Ekonomi','MJ','Manajemen Contoh',2023,'B','ACTIVE','STUDENT',2,NULL,NULL,3),
  (3,'9000000001','Dosen Contoh','dosen1@example.test','FT','Fakultas Contoh Teknik',NULL,NULL,NULL,NULL,'ACTIVE','LECTURER',NULL,1,NULL,NULL),
  (4,'2000000004','Mahasiswa Contoh Empat','2000000004@example.test','FT','Fakultas Contoh Teknik','SI','Sistem Contoh Informasi',2022,'A','ACTIVE','STUDENT',3,NULL,NULL,5),
  (5,'2000000005','Mahasiswa Contoh Lima','2000000005@example.test','FEB','Fakultas Contoh Ekonomi','MJ','Manajemen Contoh',2024,'C','ACTIVE','STUDENT',4,NULL,NULL,1),
  (6,'8000000001','Staf Contoh','staf1@example.test','BAU','Biro Contoh Umum',NULL,NULL,NULL,NULL,'ACTIVE','STAFF',NULL,NULL,1,NULL),
  (7,'2000000007','Mahasiswa Contoh Tujuh','2000000007@example.test','FT','Fakultas Contoh Teknik','TI','Teknik Contoh Informatika',2023,'B','ACTIVE','STUDENT',5,NULL,NULL,3);`);

  // Election 6 voted 10 days ago (voter-side exact times, as in the oracle seed).
  const v1 = new Date(now.getTime() - 10 * DAY_MS);
  const v2 = new Date(now.getTime() - 10 * DAY_MS + 3_600_000);
  const v3 = new Date(now.getTime() - 10 * DAY_MS + 7_200_000);
  L.push(`INSERT INTO public.election_voters (election_id, voter_id, nim, status, voting_method, tps_id, voted_at) VALUES
  (1,1,'2000000001','VERIFIED','ONLINE',NULL,NULL),
  (1,2,'2000000002','VERIFIED','TPS',1,NULL),
  (1,3,'9000000001','VERIFIED','ONLINE',NULL,NULL),
  (1,4,'2000000004','VERIFIED','ONLINE',NULL,NULL),
  (1,5,'2000000005','PENDING','ONLINE',NULL,NULL),
  (1,6,'8000000001','VERIFIED','ONLINE',NULL,NULL),
  (1,7,'2000000007','VERIFIED','TPS',1,NULL),
  (6,1,'2000000001','VERIFIED','ONLINE',NULL,${ts(v1)}),
  (6,3,'9000000001','VERIFIED','ONLINE',NULL,${ts(v2)}),
  (6,6,'8000000001','VERIFIED','TPS',3,${ts(v3)});
INSERT INTO public.voter_status (election_id, voter_id, is_eligible, has_voted, voting_method, tps_id, voted_at) VALUES
  (1,1,true,false,NULL,NULL,NULL),
  (1,2,true,false,NULL,NULL,NULL),
  (1,3,true,false,NULL,NULL,NULL),
  (1,4,true,false,NULL,NULL,NULL),
  (1,5,true,false,NULL,NULL,NULL),
  (1,6,true,false,NULL,NULL,NULL),
  (1,7,true,false,NULL,NULL,NULL),
  (6,1,true,true,'ONLINE',NULL,${ts(v1)}),
  (6,3,true,true,'ONLINE',NULL,${ts(v2)}),
  (6,6,true,true,'TPS',3,${ts(v3)});`);

  // Ballots of election 6: no voter-side value, the day only (UTC+7 midnight), ids from gen_random_uuid().
  const day = ts(jakartaMidnight(v1));
  L.push(`INSERT INTO public.votes (election_id, candidate_id, token_hash, channel, tps_id, cast_at) VALUES
  (6,4,'bl_5eed0000000000000000000000000001','ONLINE',NULL,${day}),
  (6,4,'bl_5eed0000000000000000000000000002','ONLINE',NULL,${day}),
  (6,5,'bl_5eed0000000000000000000000000003','TPS',3,${day});`);

  // Accounts (fixture password for all: local-dev-only), activated.
  const act = ts(now);
  L.push(`INSERT INTO public.user_accounts (id, username, email, password_hash, full_name, role, is_active, voter_id, tps_id, lecturer_id, staff_id, activated_at) VALUES
  (1,'admin.fixture','admin@example.test',${q(hash)},'Admin Fixture','ADMIN',true,NULL,NULL,NULL,NULL,${act}),
  (2,'operator.tps1','operator1@example.test',${q(hash)},'Operator TPS Satu','TPS_OPERATOR',true,NULL,1,NULL,NULL,${act}),
  (3,'2000000001','2000000001@example.test',${q(hash)},'Mahasiswa Contoh Satu','STUDENT',true,1,NULL,NULL,NULL,${act}),
  (4,'2000000002','2000000002@example.test',${q(hash)},'Mahasiswa Contoh Dua','STUDENT',true,2,NULL,NULL,NULL,${act}),
  (5,'9000000001','dosen1@example.test',${q(hash)},'Dosen Contoh','LECTURER',true,3,NULL,1,NULL,${act}),
  (6,'2000000004','2000000004@example.test',${q(hash)},'Mahasiswa Contoh Empat','STUDENT',true,4,NULL,NULL,NULL,${act}),
  (7,'8000000001','staf1@example.test',${q(hash)},'Staf Contoh','STAFF',true,6,NULL,NULL,1,${act}),
  (8,'superadmin.fixture','superadmin@example.test',${q(hash)},'Super Admin Fixture','SUPER_ADMIN',true,NULL,NULL,NULL,NULL,${act});`);

  // Generated ids start at 1000 (the normalizer keeps ids < 1000 verbatim): every identity column of public.
  L.push(`DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT table_name, column_name FROM information_schema.columns
           WHERE table_schema = 'public' AND is_identity = 'YES' LOOP
    EXECUTE format('SELECT setval(pg_get_serial_sequence(%L, %L), GREATEST(1000, (SELECT coalesce(max(%I), 0) + 1 FROM public.%I)), false)',
                   'public.' || r.table_name, r.column_name, r.column_name, r.table_name);
  END LOOP; END $$;`);
  return L.join("\n") + "\n";
}
