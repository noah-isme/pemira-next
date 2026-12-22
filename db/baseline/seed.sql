-- =====================================================================
-- SYNTHETIC SEED for the PROVISIONAL local baseline (db/baseline/schema.sql).
-- Contains NO real data: every name, NIM, email and phone below is invented.
-- NIMs use the reserved fake range 2000000001.. ; emails use example.test.
--
-- All accounts share the local-only fixture password  local-dev-only
-- (bcrypt cost 12, $2a$). It is a test fixture for throwaway local
-- databases and must never be used anywhere else.
--
-- Election dates are relative to the moment of seeding, so the fixture
-- election is in VOTING_OPEN for one day before and two days after seeding.
-- Idempotent only on an empty database (run once after schema.sql).
-- =====================================================================
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = myschema, public;

-- Master data ---------------------------------------------------------
INSERT INTO faculties (id, code, name) VALUES
  (1, 'FT',  'Fakultas Contoh Teknik'),
  (2, 'FEB', 'Fakultas Contoh Ekonomi');
INSERT INTO study_programs (id, faculty_id, code, name, level) VALUES
  (1, 1, 'TI', 'Teknik Contoh Informatika', 'S1'),
  (2, 2, 'MJ', 'Manajemen Contoh', 'S1');
INSERT INTO lecturer_units (id, code, name) VALUES (1, 'FT', 'Fakultas Contoh Teknik');
INSERT INTO lecturer_positions (id, category, code, name) VALUES (1, 'FUNGSIONAL', 'LEKTOR', 'Lektor');
INSERT INTO staff_units (id, code, name) VALUES (1, 'BAU', 'Biro Contoh Umum');
INSERT INTO staff_positions (id, code, name) VALUES (1, 'STAF', 'Staf');

-- Election ------------------------------------------------------------
INSERT INTO elections (id, code, name, year, status, online_enabled, tps_enabled,
                       registration_start_at, registration_end_at,
                       campaign_start_at, campaign_end_at,
                       voting_start_at, voting_end_at, slug, academic_year)
VALUES (1, 'PEMIRA-LOCAL', 'Pemira Lokal (data sintetis)', EXTRACT(YEAR FROM now())::int,
        'VOTING_OPEN', true, true,
        now() - interval '20 days', now() - interval '10 days',
        now() - interval '9 days',  now() - interval '2 days',
        now() - interval '1 day',   now() + interval '2 days',
        'pemira-lokal', '2025/2026');

INSERT INTO app_settings (key, value, description) VALUES
  ('active_election_id',  '1', 'ID election yang aktif saat ini untuk admin dashboard'),
  ('default_election_id', '1', 'ID election default untuk voter');

-- Candidates ----------------------------------------------------------
-- photo_url must be non-NULL: the Go vote path scans it into a string (NULL -> 500).
INSERT INTO candidates (id, election_id, number, name, photo_url, vision, status, short_bio, faculty_name, study_program_name, cohort_year, missions)
VALUES
  (1, 1, 1, 'Calon Satu - Wakil Satu', 'local-fixture/candidates/1.png', 'Visi contoh satu', 'PUBLISHED', 'Bio contoh', 'Fakultas Contoh Teknik', 'Teknik Contoh Informatika', 2022, '["Misi contoh A"]'),
  (2, 1, 2, 'Calon Dua - Wakil Dua',   'local-fixture/candidates/2.png', 'Visi contoh dua',  'PUBLISHED', 'Bio contoh', 'Fakultas Contoh Ekonomi', 'Manajemen Contoh', 2022, '["Misi contoh B"]');

-- TPS -----------------------------------------------------------------
INSERT INTO tps (id, election_id, code, name, location, status, voting_date, open_time, close_time, capacity_estimate, pic_name, pic_phone)
VALUES (1, 1, 'TPS-01', 'TPS Contoh 1', 'Gedung Contoh A', 'ACTIVE', current_date, '07:00', '17:00', 500, 'Petugas Contoh', '080000000000');
INSERT INTO tps_qr (id, tps_id, qr_token, is_active) VALUES (1, 1, 'local-fixture-tps-qr-0001', true);

-- Voters (fake) ---------------------------------------------------------
INSERT INTO students (id, nim, name, faculty_code, program_code, cohort_year, class_label) VALUES
  (1, '2000000001', 'Mahasiswa Contoh Satu', 'FT',  'TI', 2022, 'A'),
  (2, '2000000002', 'Mahasiswa Contoh Dua',  'FEB', 'MJ', 2023, 'B');
INSERT INTO lecturers (id, nidn, name, email, faculty_code, faculty_name, unit_id, position_id)
VALUES (1, '9000000001', 'Dosen Contoh', 'dosen1@example.test', 'FT', 'Fakultas Contoh Teknik', 1, 1);

INSERT INTO voters (id, nim, name, email, faculty_code, faculty_name, study_program_code, study_program_name,
                    cohort_year, class_label, academic_status, voter_type, voting_method, student_id, lecturer_id, semester)
VALUES
  (1, '2000000001', 'Mahasiswa Contoh Satu', '2000000001@example.test', 'FT',  'Fakultas Contoh Teknik',  'TI', 'Teknik Contoh Informatika', 2022, 'A', 'ACTIVE', 'STUDENT',  'ONLINE', 1, NULL, 5),
  (2, '2000000002', 'Mahasiswa Contoh Dua',  '2000000002@example.test', 'FEB', 'Fakultas Contoh Ekonomi', 'MJ', 'Manajemen Contoh',          2023, 'B', 'ACTIVE', 'STUDENT',  'TPS',    2, NULL, 3),
  (3, '9000000001', 'Dosen Contoh',          'dosen1@example.test',     'FT',  'Fakultas Contoh Teknik',  NULL, NULL,                        NULL, NULL, 'ACTIVE', 'LECTURER', 'ONLINE', NULL, 1, NULL);

INSERT INTO election_voters (election_id, voter_id, nim, status, voting_method, tps_id) VALUES
  (1, 1, '2000000001', 'VERIFIED', 'ONLINE', NULL),
  (1, 2, '2000000002', 'VERIFIED', 'TPS',    1),
  (1, 3, '9000000001', 'VERIFIED', 'ONLINE', NULL);

INSERT INTO voter_status (election_id, voter_id, is_eligible, has_voted, preferred_method) VALUES
  (1, 1, true, false, 'ONLINE'),
  (1, 2, true, false, 'TPS'),
  (1, 3, true, false, 'ONLINE');

-- Accounts (password for all: local-dev-only) ---------------------------
INSERT INTO user_accounts (id, username, email, password_hash, full_name, role, is_active, voter_id, tps_id, lecturer_id) VALUES
  (1, 'admin.local',    'admin@example.test',      '$2a$12$3ZwAviyTqXcZwULRO45VvOmTlYZfXCJXZidPPDCzB4t6ud6rWw4Ja', 'Admin Lokal',          'ADMIN',        true, NULL, NULL, NULL),
  (2, 'operator.tps1',  'operator1@example.test',  '$2a$12$3ZwAviyTqXcZwULRO45VvOmTlYZfXCJXZidPPDCzB4t6ud6rWw4Ja', 'Operator TPS Contoh',  'TPS_OPERATOR', true, NULL, 1,    NULL),
  (3, '2000000001',     '2000000001@example.test', '$2a$12$3ZwAviyTqXcZwULRO45VvOmTlYZfXCJXZidPPDCzB4t6ud6rWw4Ja', 'Mahasiswa Contoh Satu','STUDENT',      true, 1,    NULL, NULL),
  (4, '2000000002',     '2000000002@example.test', '$2a$12$3ZwAviyTqXcZwULRO45VvOmTlYZfXCJXZidPPDCzB4t6ud6rWw4Ja', 'Mahasiswa Contoh Dua', 'STUDENT',      true, 2,    NULL, NULL),
  (5, '9000000001',     'dosen1@example.test',     '$2a$12$3ZwAviyTqXcZwULRO45VvOmTlYZfXCJXZidPPDCzB4t6ud6rWw4Ja', 'Dosen Contoh',         'LECTURER',     true, 3,    NULL, 1);

-- Move sequences past the explicit ids --------------------------------
SELECT setval(pg_get_serial_sequence(t, 'id'), 1000, false)
FROM unnest(ARRAY['public.faculties','public.study_programs','public.lecturer_units','public.lecturer_positions',
                  'public.staff_units','public.staff_positions','public.elections','public.candidates','public.tps',
                  'public.tps_qr','public.students','public.lecturers','public.voters','public.user_accounts']) AS t;

COMMIT;
