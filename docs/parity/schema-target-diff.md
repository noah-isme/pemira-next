# Schema: oracle baseline to target (plan step 10)

Source: `db/baseline/schema.sql` (oracle, reconstructed from the Go API). Target: `db/migrations/0001_init.sql` with the local role bootstrap `db/local/roles.sql`. Corrections C1 to C18 are those of `.plans/nextjs-rewrite.md` (Approach, "Schema"). Every table, column, type, sequence, index, constraint (with its delete action), trigger and function of the baseline appears below as **kept**, **changed** or **dropped**; objects that exist only in the target are listed after that. The tables were produced by comparing the catalogs of both schemas loaded into PGlite and are checked by `tests/schema/` (the voting-method block is parsed by a test; see also "How this document is checked").

Conventions: "kept" means same name, type, nullability and default, and for indexes and constraints the same definition apart from the schema prefix. Schema `myschema` no longer exists (C1): its types and functions move to `public`, and every reference to them changes accordingly; that move alone is not counted as a change below.

## Corrections and where they land

| # | Correction | Where |
|---|---|---|
| C1 | One schema, `public`; trigger functions pin `search_path = public` | schema `myschema` dropped; 9 enums and 4 functions in `public`; `SET search_path = public` on all 4 functions |
| C2 | `voters.nim` unique | constraint `voters_nim_key` |
| C3 | `votes` = `id` uuid, `election_id`, `candidate_id`, `token_hash`, `channel`, `tps_id`, `cast_at` (no default, UTC+7 midnight by epoch arithmetic) | `votes`, `chk_votes_cast_at_jakarta_midnight`, `chk_votes_channel_tps` |
| C4 | No `vote_stats`, no `vote_tokens` | both dropped |
| C5 | No `tps_ballot_scans`, `candidate_qr_codes`, `elections.tps_require_ballot_qr` | all dropped, with `ballot_scan_status` and `votes.candidate_qr_id`, `votes.ballot_scan_id` |
| C6 | Media and logos by `storage_path` only; no `bytea` | `branding_files.data`, `candidate_media.data` dropped; `storage_path` NOT NULL |
| C7 | `voter_status.digital_signature_path` replaces the public URL | column plus `chk_voter_status_signature_is_path` |
| C8 | `admin_audit_log` | new table; `chk_admin_audit_log_voter_rows_no_candidate` |
| C9 | Row-level security on every table, no policies; all privileges of `anon`, `authenticated`, `service_role` revoked, default privileges revoked too | `DO` block and `REVOKE` / `ALTER DEFAULT PRIVILEGES` at the end of 0001; bootstrap `db/local/roles.sql` |
| C10 | Unused legacy objects left out | `migration_history`, `schema_migrations`, `registration_tokens` dropped; redundant indexes dropped (listed) |
| C11 | `password_hash` nullable, `activated_at`, email nullable and partially unique, `account_tokens` | `user_accounts`, `ux_user_accounts_email`, new `account_tokens` |
| C12 | Hash of the cast idempotency key on the voter side; no receipt stored | `voter_status.cast_idempotency_key_hash`; `vote_token_hash` dropped |
| C13 | `auth_throttle` | new table |
| C14 | One column per voting-method fact | see "Voting method: one column per fact" |
| C15 | Unique `(election_id, voter_id)` on `voter_status` and `election_voters` with a key pairing them; `has_voted` implies `voted_at` and `voting_method`; TPS vote has a station; one open check-in; `CANCELLED` | `ux_voter_status_election_voter`, `ux_election_voters_election_voter`, `voter_status_election_voter_fkey`, `chk_voter_status_voted`, `chk_voter_status_not_voted`, `chk_voter_status_tps_vote`, `chk_votes_channel_tps`, `ux_tps_checkins_one_open`, enum value `CANCELLED` |
| C16 | RESTRICT on `votes.candidate_id`, `votes.tps_id`, `voter_status.voter_id`, `voter_status.tps_id`, `election_voters.voter_id`; composite `(election_id, ...)` references for candidates and stations | `votes_candidate_fkey`, `votes_tps_fkey`, `voter_status_voter_id_fkey`, `voter_status_tps_fkey`, `election_voters_voter_id_fkey`, plus `tps_checkins_tps_fkey`, `election_voters_tps_fkey`, `published_groups_tps_fkey`; unique keys `candidates_election_id_id_key`, `tps_election_id_id_key` |
| C17 | `elections.sealed_at` | column, with `chk_elections_sealed_status`, triggers `votes_refuse_after_seal`, `published_groups_refuse_after_seal` and `elections_sealed_immutable`; also `elections.admin_closed_at` (momus round 1) |
| C18 | `published_groups` (election, leaf, group) | new table, primary key `published_groups_pkey` (election_id, generated leaf_key), `chk_published_groups_group_key` |

## Schemas

| Baseline | Status | Note |
|---|---|---|
| `myschema` | dropped | C1. Its enums and functions move to `public` |
| `public` | kept | |

## Types

| Baseline type | Status | Target | Why |
|---|---|---|---|
| `academic_status` (ACTIVE, GRADUATED, ON_LEAVE, DROPPED, INACTIVE) | kept | `public.academic_status` | moved from `myschema` (C1) |
| `ballot_scan_status` (SCANNED, APPLIED, REJECTED, DUPLICATE) | dropped | | C5: only `tps_ballot_scans` used it |
| `candidate_status` (PENDING, APPROVED, REJECTED, WITHDRAWN, PUBLISHED, DRAFT, HIDDEN, ARCHIVED) | kept | `public.candidate_status` | moved from `myschema` (C1) |
| `election_status` (DRAFT, REGISTRATION, CAMPAIGN, VOTING_OPEN, CLOSED, ARCHIVED, VERIFICATION, QUIET_PERIOD, VOTING_CLOSED, RECAP) | kept | `public.election_status` | moved from `myschema` (C1) |
| `election_voter_status` (PENDING, VERIFIED, REJECTED, VOTED, BLOCKED) | changed | `public.election_voter_status` (PENDING, VERIFIED, REJECTED) | added none, removed VOTED, BLOCKED: C14: `VOTED` duplicated `voter_status.has_voted` and `BLOCKED` duplicated the blacklist, whose single authorisation column is `voter_status.is_eligible` (sign-in: `user_accounts.is_active`); list queries derive both |
| `tps_checkin_status` (PENDING, APPROVED, REJECTED, USED, EXPIRED, VOTED) | changed | `public.tps_checkin_status` (PENDING, APPROVED, REJECTED, USED, EXPIRED, CANCELLED) | added CANCELLED, removed VOTED: the check-in state machine of docs/tps-flow.md 2.1 (C15 `CANCELLED`; Go's `VOTED` duplicated `USED`) |
| `tps_status` (DRAFT, ACTIVE, CLOSED) | kept | `public.tps_status` | moved from `myschema` (C1) |
| `user_role` (ADMIN, PANITIA, KETUA_TPS, OPERATOR_PANEL, VIEWER, STUDENT, TPS_OPERATOR, SUPER_ADMIN, LECTURER, STAFF) | kept | `public.user_role` | moved from `myschema` (C1) |
| `vote_channel` (ONLINE, TPS) | kept | `public.vote_channel` | moved from `myschema` (C1) |
| `voting_method` (ONLINE, TPS) | kept | `public.voting_method` | moved from `myschema` (C1) |

## Functions

| Baseline function | Status | Target | Why |
|---|---|---|---|
| `myschema.sync_lecturer_from_voter()` | changed | `public.sync_lecturer_from_voter()` with `SET search_path = public` | C1: body unchanged; the baseline had no pinned search_path and relied on the Go connection's `myschema,public` |
| `myschema.sync_staff_from_voter()` | changed | `public.sync_staff_from_voter()` with `SET search_path = public` | C1: body unchanged; the baseline had no pinned search_path and relied on the Go connection's `myschema,public` |
| `myschema.sync_student_from_voter()` | changed | `public.sync_student_from_voter()` with `SET search_path = public` | C1: body unchanged; the baseline had no pinned search_path and relied on the Go connection's `myschema,public` |
| `myschema.update_updated_at_column()` | changed | `public.update_updated_at_column()` with `SET search_path = public` | C1: body unchanged; the baseline had no pinned search_path and relied on the Go connection's `myschema,public` |

## Tables

| Baseline table | Status | Why |
|---|---|---|
| `app_settings` | changed | see its columns, constraints and indexes below |
| `branding_files` | changed | see its columns, constraints and indexes below |
| `branding_settings` | kept | columns as the baseline; id generation as noted below |
| `candidate_media` | changed | see its columns, constraints and indexes below |
| `candidate_qr_codes` | dropped | C5: no printed ballot QR, so no candidate QR |
| `candidates` | changed | see its columns, constraints and indexes below |
| `election_voters` | changed | see its columns, constraints and indexes below |
| `elections` | changed | see its columns, constraints and indexes below |
| `faculties` | kept | columns as the baseline; id generation as noted below |
| `lecturer_positions` | kept | columns as the baseline; id generation as noted below |
| `lecturer_units` | kept | columns as the baseline; id generation as noted below |
| `lecturers` | kept | columns as the baseline; id generation as noted below |
| `migration_history` | dropped | C10: legacy migration tracker; the runner keeps its own bookkeeping table |
| `registration_tokens` | dropped | C10/C11: self-registration is not ported; activation uses `account_tokens` |
| `schema_migrations` | dropped | C10: legacy golang-migrate tracker; the runner keeps its own bookkeeping table |
| `staff_members` | kept | columns as the baseline; id generation as noted below |
| `staff_positions` | kept | columns as the baseline; id generation as noted below |
| `staff_units` | kept | columns as the baseline; id generation as noted below |
| `students` | changed | see its columns, constraints and indexes below |
| `study_programs` | kept | columns as the baseline; id generation as noted below |
| `tps` | changed | see its columns, constraints and indexes below |
| `tps_ballot_scans` | dropped | C5: held voter and candidate in one row; no printed ballot QR |
| `tps_checkins` | changed | see its columns, constraints and indexes below |
| `tps_qr` | changed | see its columns, constraints and indexes below |
| `user_accounts` | changed | see its columns, constraints and indexes below |
| `user_sessions` | changed | see its columns, constraints and indexes below |
| `vote_stats` | dropped | C4: counter updated inside the vote transaction; linked vote to voter by timing. Results come from `votes` through the publication function |
| `vote_tokens` | dropped | C4: shared token hash linked voter and ballot |
| `voter_status` | changed | see its columns, constraints and indexes below |
| `voter_tps_qr` | changed | see its columns, constraints and indexes below |
| `voters` | changed | see its columns, constraints and indexes below |
| `votes` | changed | see its columns, constraints and indexes below |

## Columns

Id generation, everywhere: each baseline `id bigint DEFAULT nextval('<table>_id_seq')` (and `migration_history.id integer`) becomes `bigint GENERATED BY DEFAULT AS IDENTITY` in the target; explicit ids can still be inserted (the target seed does). `votes.id` is the exception (uuid, C3). This is listed once here rather than as a change on every `id` row; those rows say "kept (identity)".

### `app_settings`

Kept: `app_settings.key`, `app_settings.value`, `app_settings.description`, `app_settings.updated_at`.

| Column | Status | Why |
|---|---|---|
| `app_settings.updated_by` | changed: bigint | integer referencing a bigint key; widened to bigint |

### `branding_files`

Kept: `branding_files.id`, `branding_files.election_id`, `branding_files.slot`, `branding_files.content_type`, `branding_files.size_bytes`, `branding_files.created_at`, `branding_files.created_by_admin_id`.

| Column | Status | Why |
|---|---|---|
| `branding_files.storage_path` | changed: text NOT NULL | C6: the only storage mechanism, so required |
| `branding_files.data` bytea | dropped | C6: no bytea data columns (500 MB database limit; Storage only) |

### `branding_settings`

Kept: `branding_settings.id` (identity), `branding_settings.election_id`, `branding_settings.primary_logo_id`, `branding_settings.secondary_logo_id`, `branding_settings.updated_by_admin_id`, `branding_settings.updated_at`.

### `candidate_media`

Kept: `candidate_media.id`, `candidate_media.candidate_id`, `candidate_media.slot`, `candidate_media.file_name`, `candidate_media.content_type`, `candidate_media.size_bytes`, `candidate_media.created_at`.

| Column | Status | Why |
|---|---|---|
| `candidate_media.storage_path` | changed: text NOT NULL | C6: the only storage mechanism, so required |
| `candidate_media.created_by_admin_id` bigint | dropped | a reference to `user_accounts` would put an account-identifying column in a candidate-side table (catalog rule, C3-C5); the uploader is recorded in `admin_audit_log` (C8) |
| `candidate_media.data` bytea | dropped | C6: no bytea data columns |

### `candidate_qr_codes`

Dropped with the table (C5): `candidate_qr_codes.id`, `candidate_qr_codes.election_id`, `candidate_qr_codes.candidate_id`, `candidate_qr_codes.version`, `candidate_qr_codes.qr_token`, `candidate_qr_codes.is_active`, `candidate_qr_codes.created_at`, `candidate_qr_codes.rotated_at`.

### `candidates`

Kept: `candidates.id` (identity), `candidates.election_id`, `candidates.number`, `candidates.vision`, `candidates.photo_url`, `candidates.status`, `candidates.created_at`, `candidates.updated_at`, `candidates.name`, `candidates.short_bio`, `candidates.long_bio`, `candidates.tagline`, `candidates.faculty_name`, `candidates.study_program_name`, `candidates.cohort_year`, `candidates.missions`, `candidates.main_programs`, `candidates.media`, `candidates.social_links`, `candidates.photo_media_id`, `candidates.deleted_at`.

| Column | Status | Why |
|---|---|---|
| `candidates.updated_by_admin_id` bigint | dropped | as `candidate_media.created_by_admin_id`; recorded in `admin_audit_log` |
| `candidates.deleted_by_admin_id` bigint | dropped | as `candidate_media.created_by_admin_id`; recorded in `admin_audit_log` |

### `election_voters`

Kept: `election_voters.id` (identity), `election_voters.election_id`, `election_voters.voter_id`, `election_voters.nim`, `election_voters.status`, `election_voters.voting_method`, `election_voters.tps_id`, `election_voters.checked_in_at`, `election_voters.voted_at`, `election_voters.created_at`, `election_voters.updated_at`.

### `elections`

Kept: `elections.id` (identity), `elections.code`, `elections.name`, `elections.year`, `elections.status`, `elections.online_enabled`, `elections.tps_enabled`, `elections.registration_start_at`, `elections.registration_end_at`, `elections.campaign_start_at`, `elections.campaign_end_at`, `elections.voting_start_at`, `elections.voting_end_at`, `elections.recap_start_at`, `elections.recap_end_at`, `elections.description`, `elections.created_at`, `elections.updated_at`, `elections.verification_start_at`, `elections.verification_end_at`, `elections.quiet_start_at`, `elections.quiet_end_at`, `elections.announcement_at`, `elections.finished_at`, `elections.academic_year`, `elections.current_phase`, `elections.online_login_url`, `elections.online_max_sessions_per_voter`, `elections.tps_require_checkin`, `elections.tps_max`, `elections.slug`.

| Column | Status | Why |
|---|---|---|
| `elections.tps_require_ballot_qr` boolean | dropped | C5: no printed ballot QR (user decision) |
| `elections.admin_closed_at` timestamp with time zone | new | set only by the admin close action; the lazy status update never writes it; `voting_end_at` stays the schedule. Lets the automatic seal tell "closed by an admin" from "past the scheduled end". NULL whenever the status is `VOTING_OPEN` (`chk_elections_admin_closed_not_open`): extending voting of an unsealed election clears it in the same UPDATE |
| `elections.sealed_at` timestamp with time zone | new | C17: set by the seal transaction, as its last write; only in a closed status (`chk_elections_sealed_status`); immutable afterwards (trigger `elections_sealed_immutable`) |

### `faculties`

Kept: `faculties.id` (identity), `faculties.code`, `faculties.name`, `faculties.created_at`, `faculties.updated_at`.

### `lecturer_positions`

Kept: `lecturer_positions.id` (identity), `lecturer_positions.category`, `lecturer_positions.code`, `lecturer_positions.name`, `lecturer_positions.created_at`, `lecturer_positions.updated_at`.

### `lecturer_units`

Kept: `lecturer_units.id` (identity), `lecturer_units.code`, `lecturer_units.name`, `lecturer_units.created_at`, `lecturer_units.updated_at`.

### `lecturers`

Kept: `lecturers.id` (identity), `lecturers.nidn`, `lecturers.name`, `lecturers.email`, `lecturers.faculty_code`, `lecturers.faculty_name`, `lecturers.department_code`, `lecturers.department_name`, `lecturers.position`, `lecturers.employment_status`, `lecturers.created_at`, `lecturers.updated_at`, `lecturers.unit_id`, `lecturers.position_id`.

### `migration_history`

Dropped with the table (C10): `migration_history.id`, `migration_history.version`, `migration_history.name`, `migration_history.applied_at`, `migration_history.success`.

### `registration_tokens`

Dropped with the table (C10/C11): `registration_tokens.id`, `registration_tokens.election_id`, `registration_tokens.voter_id`, `registration_tokens.tps_id`, `registration_tokens.token`, `registration_tokens.expires_at`, `registration_tokens.used_at`, `registration_tokens.created_at`.

### `schema_migrations`

Dropped with the table (C10): `schema_migrations.version`, `schema_migrations.dirty`.

### `staff_members`

Kept: `staff_members.id` (identity), `staff_members.nip`, `staff_members.name`, `staff_members.email`, `staff_members.unit_code`, `staff_members.unit_name`, `staff_members.position`, `staff_members.employment_status`, `staff_members.created_at`, `staff_members.updated_at`, `staff_members.unit_id`, `staff_members.position_id`.

### `staff_positions`

Kept: `staff_positions.id` (identity), `staff_positions.code`, `staff_positions.name`, `staff_positions.created_at`, `staff_positions.updated_at`.

### `staff_units`

Kept: `staff_units.id` (identity), `staff_units.code`, `staff_units.name`, `staff_units.created_at`, `staff_units.updated_at`.

### `students`

Kept: `students.id` (identity), `students.nim`, `students.name`, `students.faculty_code`, `students.program_code`, `students.cohort_year`, `students.class_label`, `students.created_at`, `students.updated_at`.

### `study_programs`

Kept: `study_programs.id` (identity), `study_programs.faculty_id`, `study_programs.code`, `study_programs.name`, `study_programs.level`, `study_programs.created_at`, `study_programs.updated_at`.

### `tps`

Kept: `tps.id` (identity), `tps.election_id`, `tps.code`, `tps.name`, `tps.location`, `tps.status`, `tps.voting_date`, `tps.open_time`, `tps.close_time`, `tps.capacity_estimate`, `tps.area_faculty_id`, `tps.pic_name`, `tps.pic_phone`, `tps.notes`, `tps.created_at`, `tps.updated_at`.

### `tps_ballot_scans`

Dropped with the table (C5): `tps_ballot_scans.id`, `tps_ballot_scans.election_id`, `tps_ballot_scans.tps_id`, `tps_ballot_scans.checkin_id`, `tps_ballot_scans.voter_id`, `tps_ballot_scans.candidate_id`, `tps_ballot_scans.candidate_qr_id`, `tps_ballot_scans.raw_payload`, `tps_ballot_scans.payload_valid`, `tps_ballot_scans.status`, `tps_ballot_scans.rejected_reason`, `tps_ballot_scans.scanned_by_user_id`, `tps_ballot_scans.scanned_at`.

### `tps_checkins`

Kept: `tps_checkins.id` (identity), `tps_checkins.election_id`, `tps_checkins.tps_id`, `tps_checkins.qr_id`, `tps_checkins.voter_id`, `tps_checkins.status`, `tps_checkins.scan_at`, `tps_checkins.approved_at`, `tps_checkins.approved_by_id`, `tps_checkins.rejection_reason`, `tps_checkins.created_at`.

| Column | Status | Why |
|---|---|---|
| `tps_checkins.expires_at` | changed: timestamp with time zone NOT NULL | docs/tps-flow.md 2.3: every check-in has a lifetime (PENDING 10 min, APPROVED 15 min) |
| `tps_checkins.voted_at` timestamp with time zone | dropped | replaced by `tps_checkins.used_at` (docs/tps-flow.md 2.1); the exact cast time lives in `voter_status.voted_at` |
| `tps_checkins.source` text | new | docs/tps-flow.md 2.1: VOTER_SCAN, OPERATOR_SCAN, OPERATOR_MANUAL (check `chk_tps_checkins_source`) |
| `tps_checkins.rejected_by_id` bigint | new | docs/tps-flow.md 2.1 (T5); references `user_accounts` ON DELETE SET NULL |
| `tps_checkins.cancelled_by` text | new | docs/tps-flow.md 2.1: VOTER, OPERATOR, ONLINE_CAST, ADMIN; set if and only if CANCELLED |
| `tps_checkins.used_at` timestamp with time zone | new | docs/tps-flow.md T9; set if and only if USED |
| `tps_checkins.ended_at` timestamp with time zone | new | docs/tps-flow.md 2.1: set if and only if terminal |

### `tps_qr`

Kept: `tps_qr.id` (identity), `tps_qr.tps_id`, `tps_qr.is_active`, `tps_qr.created_at`, `tps_qr.rotated_at`.

| Column | Status | Why |
|---|---|---|
| `tps_qr.qr_token` text | dropped | renamed `tps_qr.secret` (docs/tps-flow.md section 4: `PEMIRA|S1|<tps_code>|<secret>`); unique index renamed with it |
| `tps_qr.secret` text | new | renamed from `tps_qr.qr_token` (docs/tps-flow.md section 4) |

### `user_accounts`

Kept: `user_accounts.id` (identity), `user_accounts.username`, `user_accounts.full_name`, `user_accounts.role`, `user_accounts.is_active`, `user_accounts.created_at`, `user_accounts.updated_at`, `user_accounts.lecturer_id`, `user_accounts.staff_id`, `user_accounts.voter_id`, `user_accounts.tps_id`, `user_accounts.last_login_at`, `user_accounts.login_count`.

| Column | Status | Why |
|---|---|---|
| `user_accounts.email` | changed: text | C11: email optional for imported accounts; unique only over non-null values |
| `user_accounts.password_hash` | changed: text | C11: an imported account has no password until activated with a committee code |
| `user_accounts.activated_at` timestamp with time zone | new | C11 |

### `user_sessions`

Kept: `user_sessions.id` (identity), `user_sessions.user_id`, `user_sessions.refresh_token_hash`, `user_sessions.user_agent`, `user_sessions.ip_address`, `user_sessions.created_at`, `user_sessions.expires_at`, `user_sessions.revoked_at`.

| Column | Status | Why |
|---|---|---|
| `user_sessions.previous_token_hash` text | new | refresh rotation with a 10-second grace window (plan, Sessions) |
| `user_sessions.rotated_at` timestamp with time zone | new | refresh rotation with a 10-second grace window (plan, Sessions) |

### `vote_stats`

Dropped with the table (C4): `vote_stats.election_id`, `vote_stats.candidate_id`, `vote_stats.total_votes`, `vote_stats.updated_at`.

### `vote_tokens`

Dropped with the table (C4): `vote_tokens.id`, `vote_tokens.election_id`, `vote_tokens.voter_id`, `vote_tokens.token_hash`, `vote_tokens.method`, `vote_tokens.tps_id`, `vote_tokens.issued_at`, `vote_tokens.used_at`, `vote_tokens.created_at`.

### `voter_status`

Kept: `voter_status.id` (identity), `voter_status.election_id`, `voter_status.voter_id`, `voter_status.is_eligible`, `voter_status.has_voted`, `voter_status.voting_method`, `voter_status.tps_id`, `voter_status.voted_at`, `voter_status.created_at`, `voter_status.updated_at`.

| Column | Status | Why |
|---|---|---|
| `voter_status.vote_token_hash` text | dropped | C3/C12: shared with `votes.token_hash` in Go, which linked voter and ballot; replaced by `voter_status.cast_idempotency_key_hash`, which is never shared with the ballot side |
| `voter_status.preferred_method` voting_method | dropped | C14: duplicate of `election_voters.voting_method` (preference) |
| `voter_status.online_allowed` boolean | dropped | C14: channel availability is decided only by `elections.online_enabled` and `voter_status.is_eligible` |
| `voter_status.tps_allowed` boolean | dropped | C14: channel availability is decided only by `elections.tps_enabled` and `voter_status.is_eligible` |
| `voter_status.digital_signature_url` text | dropped | C7: replaced by `voter_status.digital_signature_path`, an object path in a private bucket (Go stored a guessable public URL) |
| `voter_status.cast_idempotency_key_hash` text | new | C12 |
| `voter_status.digital_signature_path` text | new | C7 |

### `voter_tps_qr`

Kept: `voter_tps_qr.id` (identity), `voter_tps_qr.voter_id`, `voter_tps_qr.election_id`, `voter_tps_qr.rotated_at`, `voter_tps_qr.created_at`.

| Column | Status | Why |
|---|---|---|
| `voter_tps_qr.qr_token` text | dropped | docs/tps-flow.md section 3: the voter QR is an HMAC-signed payload; the row keeps only the MAC key `voter_tps_qr.secret`, rotated in place |
| `voter_tps_qr.is_active` boolean | dropped | one row per (election, voter), rotated in place, so no active flag |
| `voter_tps_qr.secret` text | new | docs/tps-flow.md section 3: MAC key of the voter QR, 32 random bytes as text (no bytea, C6) |

### `voters`

Kept: `voters.id` (identity), `voters.nim`, `voters.name`, `voters.email`, `voters.faculty_code`, `voters.faculty_name`, `voters.study_program_code`, `voters.study_program_name`, `voters.cohort_year`, `voters.class_label`, `voters.academic_status`, `voters.created_at`, `voters.updated_at`, `voters.voter_type`, `voters.phone`, `voters.photo_url`, `voters.bio`, `voters.student_id`, `voters.lecturer_id`, `voters.staff_id`, `voters.semester`.

| Column | Status | Why |
|---|---|---|
| `voters.voting_method` voting_method | dropped | C14: duplicate of `election_voters.voting_method` |
| `voters.voting_method_preference` character varying | dropped | C14: duplicate of `election_voters.voting_method` |

### `votes`

Kept: `votes.election_id`, `votes.candidate_id`, `votes.token_hash`, `votes.channel`, `votes.tps_id`.

| Column | Status | Why |
|---|---|---|
| `votes.id` | changed: uuid NOT NULL DEFAULT gen_random_uuid() | C3: uuid from `gen_random_uuid()`, so a ballot id can never coincide with a voter-side id or reveal insertion order |
| `votes.cast_at` | changed: timestamp with time zone NOT NULL | C3: no default; always a UTC+7 midnight (constraint `chk_votes_cast_at_jakarta_midnight`) |
| `votes.candidate_qr_id` bigint | dropped | C3/C5: candidate QR removed |
| `votes.ballot_scan_id` bigint | dropped | C3/C5: ballot scans removed |

## Sequences

| Baseline sequence | Status | Why |
|---|---|---|
| `branding_settings_id_seq` | changed | replaced by the identity sequence of `branding_settings.id` (same name, owned by the column) |
| `candidate_qr_codes_id_seq` | dropped | with table `candidate_qr_codes` |
| `candidates_id_seq` | changed | replaced by the identity sequence of `candidates.id` (same name, owned by the column) |
| `election_voters_id_seq` | changed | replaced by the identity sequence of `election_voters.id` (same name, owned by the column) |
| `elections_id_seq` | changed | replaced by the identity sequence of `elections.id` (same name, owned by the column) |
| `faculties_id_seq` | changed | replaced by the identity sequence of `faculties.id` (same name, owned by the column) |
| `lecturer_positions_id_seq` | changed | replaced by the identity sequence of `lecturer_positions.id` (same name, owned by the column) |
| `lecturer_units_id_seq` | changed | replaced by the identity sequence of `lecturer_units.id` (same name, owned by the column) |
| `lecturers_id_seq` | changed | replaced by the identity sequence of `lecturers.id` (same name, owned by the column) |
| `migration_history_id_seq` | dropped | with table `migration_history` |
| `registration_tokens_id_seq` | dropped | with table `registration_tokens` |
| `staff_members_id_seq` | changed | replaced by the identity sequence of `staff_members.id` (same name, owned by the column) |
| `staff_positions_id_seq` | changed | replaced by the identity sequence of `staff_positions.id` (same name, owned by the column) |
| `staff_units_id_seq` | changed | replaced by the identity sequence of `staff_units.id` (same name, owned by the column) |
| `students_id_seq` | changed | replaced by the identity sequence of `students.id` (same name, owned by the column) |
| `study_programs_id_seq` | changed | replaced by the identity sequence of `study_programs.id` (same name, owned by the column) |
| `tps_ballot_scans_id_seq` | dropped | with table `tps_ballot_scans` |
| `tps_checkins_id_seq` | changed | replaced by the identity sequence of `tps_checkins.id` (same name, owned by the column) |
| `tps_id_seq` | changed | replaced by the identity sequence of `tps.id` (same name, owned by the column) |
| `tps_qr_id_seq` | changed | replaced by the identity sequence of `tps_qr.id` (same name, owned by the column) |
| `user_accounts_id_seq` | changed | replaced by the identity sequence of `user_accounts.id` (same name, owned by the column) |
| `user_sessions_id_seq` | changed | replaced by the identity sequence of `user_sessions.id` (same name, owned by the column) |
| `vote_tokens_id_seq` | dropped | with table `vote_tokens` |
| `voter_status_id_seq` | changed | replaced by the identity sequence of `voter_status.id` (same name, owned by the column) |
| `voter_tps_qr_id_seq` | changed | replaced by the identity sequence of `voter_tps_qr.id` (same name, owned by the column) |
| `voters_id_seq` | changed | replaced by the identity sequence of `voters.id` (same name, owned by the column) |
| `votes_id_seq` | dropped | C3: `votes.id` is a uuid |

## Indexes (not backing a primary key or unique constraint)

| Baseline index | Status | Target definition or reason |
|---|---|---|
| `idx_app_settings_key` | dropped | redundant with the primary key `app_settings_pkey` |
| `idx_ballot_scans_checkin` | dropped | with table `tps_ballot_scans` |
| `idx_ballot_scans_election` | dropped | with table `tps_ballot_scans` |
| `idx_ballot_scans_status` | dropped | with table `tps_ballot_scans` |
| `idx_ballot_scans_tps` | dropped | with table `tps_ballot_scans` |
| `idx_ballot_scans_voter` | dropped | with table `tps_ballot_scans` |
| `idx_branding_files_election_slot` | kept | |
| `idx_candidate_media_candidate` | kept | |
| `idx_candidates_deleted_at` | kept | |
| `idx_candidates_election` | dropped | redundant: `candidates_election_id_id_key` leads with `election_id` |
| `idx_candidates_status` | kept | |
| `idx_election_voters_election` | dropped | redundant: `ux_election_voters_election_voter` leads with `election_id` |
| `idx_election_voters_status` | kept | |
| `idx_election_voters_voter` | kept | |
| `idx_elections_announcement_at` | kept | |
| `idx_elections_finished_at` | kept | |
| `idx_elections_quiet_range` | kept | |
| `idx_elections_status` | kept | |
| `idx_elections_verification_range` | kept | |
| `idx_elections_year` | kept | |
| `idx_lecturers_department` | kept | |
| `idx_lecturers_faculty` | kept | |
| `idx_registration_tokens_election` | dropped | with table `registration_tokens` |
| `idx_registration_tokens_tps` | dropped | with table `registration_tokens` |
| `idx_staff_members_unit` | kept | |
| `idx_students_cohort` | kept | |
| `idx_students_faculty` | kept | |
| `idx_students_nim` | dropped | redundant with `students_nim_key` |
| `idx_tps_checkins_election_voter_status` | kept | |
| `idx_tps_checkins_tps_status_scan` | kept | |
| `idx_tps_election` | dropped | redundant: `tps_election_id_id_key` and `ux_tps_election_code` lead with `election_id` |
| `idx_tps_qr_active_tps` | kept | |
| `idx_tps_status` | kept | |
| `idx_user_accounts_last_login` | kept | |
| `idx_user_accounts_lecturer_id` | kept | |
| `idx_user_accounts_role` | kept | |
| `idx_user_accounts_staff_id` | kept | |
| `idx_user_accounts_tps_id` | kept | |
| `idx_user_accounts_voter_id` | dropped | replaced by the unique partial index `ux_user_accounts_voter_id` (one account per voter; `enrolVoter` creates exactly one) |
| `idx_user_sessions_expires_at` | kept | |
| `idx_user_sessions_user` | kept | |
| `idx_vote_stats_candidate` | dropped | with table `vote_stats` |
| `idx_vote_stats_election` | dropped | with table `vote_stats` |
| `idx_vote_tokens_election_used` | dropped | with table `vote_tokens` |
| `idx_vote_tokens_tps` | dropped | with table `vote_tokens` |
| `idx_voter_status_election_has_voted` | kept | |
| `idx_voters_academic_status` | kept | |
| `idx_voters_email` | kept | |
| `idx_voters_semester` | kept | |
| `idx_voters_student_id` | kept | |
| `idx_voters_updated_at` | kept | |
| `idx_votes_election_candidate` | kept | |
| `idx_votes_election_channel` | kept | |
| `idx_votes_election_tps` | kept | |
| `ux_candidate_media_profile` | kept | |
| `ux_candidates_election_number` | kept | |
| `ux_election_voters_election_nim` | kept | |
| `ux_elections_code` | kept | |
| `ux_elections_slug` | kept | |
| `ux_lecturer_positions_code` | kept | |
| `ux_lecturers_nidn` | kept | |
| `ux_staff_members_nip` | kept | |
| `ux_study_programs_faculty_code` | kept | |
| `ux_tps_active_qr` | kept | |
| `ux_tps_election_code` | kept | |
| `ux_tps_qr_token` | dropped | renamed `ux_tps_qr_secret` with the column |
| `ux_user_accounts_email` | changed | `CREATE UNIQUE INDEX ux_user_accounts_email ON public.user_accounts USING btree (lower(email)) WHERE (email IS NOT NULL)`; C11: partial (`WHERE email IS NOT NULL`) and case-insensitive (`lower(email)`) |
| `ux_user_accounts_username` | kept | |
| `ux_user_sessions_token_hash` | kept | |
| `ux_vote_tokens_election_voter` | dropped | with table `vote_tokens` |
| `ux_vote_tokens_token_hash` | dropped | with table `vote_tokens` |
| `ux_voter_status_election_voter` | changed | now the unique constraint of the same name (C15), so it can be referenced |
| `ux_voter_status_token_hash` | dropped | C12: column `vote_token_hash` dropped |
| `ux_votes_token_hash` | kept | |

## Constraints and delete actions

For foreign keys the delete action is given as baseline to target.

| Baseline constraint | Table | Kind | Status | Target, delete action, reason |
|---|---|---|---|---|
| `app_settings_pkey` | `app_settings` | primary key | kept |  |
| `app_settings_updated_by_fkey` | `app_settings` | foreign key ON DELETE NO ACTION | kept | delete action NO ACTION |
| `branding_files_created_by_admin_id_fkey` | `branding_files` | foreign key ON DELETE SET NULL | kept | delete action SET NULL |
| `branding_files_election_id_fkey` | `branding_files` | foreign key ON DELETE CASCADE | kept | delete action CASCADE |
| `branding_files_pkey` | `branding_files` | primary key | kept |  |
| `branding_files_slot_check` | `branding_files` | check | kept |  |
| `branding_settings_election_id_fkey` | `branding_settings` | foreign key ON DELETE CASCADE | kept | delete action CASCADE |
| `branding_settings_election_id_key` | `branding_settings` | unique | kept |  |
| `branding_settings_pkey` | `branding_settings` | primary key | kept |  |
| `branding_settings_primary_logo_id_fkey` | `branding_settings` | foreign key ON DELETE SET NULL | kept | delete action SET NULL |
| `branding_settings_secondary_logo_id_fkey` | `branding_settings` | foreign key ON DELETE SET NULL | kept | delete action SET NULL |
| `branding_settings_updated_by_admin_id_fkey` | `branding_settings` | foreign key ON DELETE SET NULL | kept | delete action SET NULL |
| `candidate_media_candidate_id_fkey` | `candidate_media` | foreign key ON DELETE CASCADE | kept | delete action CASCADE |
| `candidate_media_created_by_admin_id_fkey` | `candidate_media` | foreign key ON DELETE SET NULL | dropped | column dropped (see `candidate_media.created_by_admin_id`) |
| `candidate_media_pkey` | `candidate_media` | primary key | kept |  |
| `candidate_media_slot_check` | `candidate_media` | check | kept |  |
| `candidate_qr_codes_candidate_id_fkey` | `candidate_qr_codes` | foreign key ON DELETE CASCADE | dropped | with table `candidate_qr_codes` |
| `candidate_qr_codes_election_id_fkey` | `candidate_qr_codes` | foreign key ON DELETE CASCADE | dropped | with table `candidate_qr_codes` |
| `candidate_qr_codes_pkey` | `candidate_qr_codes` | primary key | dropped | with table `candidate_qr_codes` |
| `uq_candidate_qr_active` | `candidate_qr_codes` | unique | dropped | with table `candidate_qr_codes` |
| `uq_candidate_qr_token` | `candidate_qr_codes` | unique | dropped | with table `candidate_qr_codes` |
| `candidates_deleted_by_admin_id_fkey` | `candidates` | foreign key ON DELETE SET NULL | dropped | column dropped (see `candidates.deleted_by_admin_id`) |
| `candidates_election_id_fkey` | `candidates` | foreign key ON DELETE CASCADE | kept | delete action CASCADE |
| `candidates_photo_media_id_fkey` | `candidates` | foreign key ON DELETE SET NULL | kept | delete action SET NULL |
| `candidates_pkey` | `candidates` | primary key | kept |  |
| `candidates_updated_by_admin_id_fkey` | `candidates` | foreign key ON DELETE SET NULL | dropped | column dropped (see `candidates.updated_by_admin_id`) |
| `election_voters_election_id_fkey` | `election_voters` | foreign key ON DELETE CASCADE | kept | delete action CASCADE |
| `election_voters_pkey` | `election_voters` | primary key | kept |  |
| `election_voters_tps_id_fkey` | `election_voters` | foreign key ON DELETE SET NULL | changed | composite like every station reference: replaced by `election_voters_tps_fkey` (election_id, tps_id) ON DELETE SET NULL (tps_id) (PostgreSQL 15+ column list), so deleting a station clears only the preference |
| `election_voters_voter_id_fkey` | `election_voters` | foreign key ON DELETE CASCADE | changed | foreign key `FOREIGN KEY (voter_id) REFERENCES voters(id) ON DELETE RESTRICT` ON DELETE RESTRICT; C16: ON DELETE CASCADE becomes RESTRICT. In addition `election_voters_voter_nim_fkey` (voter_id, nim) to voters (id, nim) ON UPDATE CASCADE keeps the `nim` copy equal to the voter's |
| `ux_election_voters_election_voter` | `election_voters` | unique | kept |  |
| `chk_election_mode_enabled` | `elections` | check | kept |  |
| `elections_pkey` | `elections` | primary key | kept |  |
| `faculties_code_key` | `faculties` | unique | kept |  |
| `faculties_pkey` | `faculties` | primary key | kept |  |
| `lecturer_positions_category_check` | `lecturer_positions` | check | kept |  |
| `lecturer_positions_pkey` | `lecturer_positions` | primary key | kept |  |
| `lecturer_units_code_key` | `lecturer_units` | unique | kept |  |
| `lecturer_units_pkey` | `lecturer_units` | primary key | kept |  |
| `lecturers_pkey` | `lecturers` | primary key | kept |  |
| `lecturers_position_id_fkey` | `lecturers` | foreign key ON DELETE SET NULL | kept | delete action SET NULL |
| `lecturers_unit_id_fkey` | `lecturers` | foreign key ON DELETE SET NULL | kept | delete action SET NULL |
| `migration_history_pkey` | `migration_history` | primary key | dropped | with table `migration_history` |
| `registration_tokens_election_id_fkey` | `registration_tokens` | foreign key ON DELETE CASCADE | dropped | with table `registration_tokens` |
| `registration_tokens_pkey` | `registration_tokens` | primary key | dropped | with table `registration_tokens` |
| `registration_tokens_tps_id_fkey` | `registration_tokens` | foreign key ON DELETE SET NULL | dropped | with table `registration_tokens` |
| `registration_tokens_voter_id_fkey` | `registration_tokens` | foreign key ON DELETE CASCADE | dropped | with table `registration_tokens` |
| `ux_registration_tokens_token` | `registration_tokens` | unique | dropped | with table `registration_tokens` |
| `schema_migrations_pkey` | `schema_migrations` | primary key | dropped | with table `schema_migrations` |
| `staff_members_pkey` | `staff_members` | primary key | kept |  |
| `staff_members_position_id_fkey` | `staff_members` | foreign key ON DELETE SET NULL | kept | delete action SET NULL |
| `staff_members_unit_id_fkey` | `staff_members` | foreign key ON DELETE SET NULL | kept | delete action SET NULL |
| `staff_positions_code_key` | `staff_positions` | unique | kept |  |
| `staff_positions_pkey` | `staff_positions` | primary key | kept |  |
| `staff_units_code_key` | `staff_units` | unique | kept |  |
| `staff_units_pkey` | `staff_units` | primary key | kept |  |
| `students_nim_key` | `students` | unique | kept |  |
| `students_pkey` | `students` | primary key | kept |  |
| `study_programs_faculty_id_fkey` | `study_programs` | foreign key ON DELETE CASCADE | kept | delete action CASCADE |
| `study_programs_pkey` | `study_programs` | primary key | kept |  |
| `tps_election_id_fkey` | `tps` | foreign key ON DELETE CASCADE | kept | delete action CASCADE |
| `tps_pkey` | `tps` | primary key | kept |  |
| `tps_ballot_scans_candidate_id_fkey` | `tps_ballot_scans` | foreign key ON DELETE SET NULL | dropped | with table `tps_ballot_scans` |
| `tps_ballot_scans_candidate_qr_id_fkey` | `tps_ballot_scans` | foreign key ON DELETE SET NULL | dropped | with table `tps_ballot_scans` |
| `tps_ballot_scans_checkin_id_fkey` | `tps_ballot_scans` | foreign key ON DELETE CASCADE | dropped | with table `tps_ballot_scans` |
| `tps_ballot_scans_election_id_fkey` | `tps_ballot_scans` | foreign key ON DELETE CASCADE | dropped | with table `tps_ballot_scans` |
| `tps_ballot_scans_pkey` | `tps_ballot_scans` | primary key | dropped | with table `tps_ballot_scans` |
| `tps_ballot_scans_scanned_by_user_id_fkey` | `tps_ballot_scans` | foreign key ON DELETE RESTRICT | dropped | with table `tps_ballot_scans` |
| `tps_ballot_scans_tps_id_fkey` | `tps_ballot_scans` | foreign key ON DELETE CASCADE | dropped | with table `tps_ballot_scans` |
| `tps_ballot_scans_voter_id_fkey` | `tps_ballot_scans` | foreign key ON DELETE CASCADE | dropped | with table `tps_ballot_scans` |
| `tps_checkins_approved_by_id_fkey` | `tps_checkins` | foreign key ON DELETE SET NULL | kept | delete action SET NULL |
| `tps_checkins_election_id_fkey` | `tps_checkins` | foreign key ON DELETE CASCADE | kept | delete action CASCADE |
| `tps_checkins_pkey` | `tps_checkins` | primary key | kept |  |
| `tps_checkins_qr_id_fkey` | `tps_checkins` | foreign key ON DELETE RESTRICT | changed | replaced by `tps_checkins_qr_fkey` (tps_id, qr_id) to tps_qr (tps_id, id) ON DELETE SET NULL (qr_id): the QR must be one of the same station's; RESTRICT became SET NULL because with RESTRICT deleting an election that has check-ins failed or succeeded depending on cascade order |
| `tps_checkins_tps_id_fkey` | `tps_checkins` | foreign key ON DELETE CASCADE | changed | C16: replaced by `tps_checkins_tps_fkey` (election_id, tps_id) ON DELETE CASCADE (action kept; station deletion with check-ins is refused by the app, step 27) |
| `tps_checkins_voter_id_fkey` | `tps_checkins` | foreign key ON DELETE CASCADE | kept | delete action CASCADE |
| `tps_qr_pkey` | `tps_qr` | primary key | kept |  |
| `tps_qr_tps_id_fkey` | `tps_qr` | foreign key ON DELETE CASCADE | kept | delete action CASCADE |
| `fk_user_accounts_lecturer` | `user_accounts` | foreign key ON DELETE SET NULL | dropped | duplicate of `user_accounts_lecturer_id_fkey` (same column, same action) |
| `fk_user_accounts_staff` | `user_accounts` | foreign key ON DELETE SET NULL | dropped | duplicate of `user_accounts_staff_id_fkey` (same column, same action) |
| `fk_user_accounts_tps` | `user_accounts` | foreign key ON DELETE SET NULL | changed | renamed `user_accounts_tps_id_fkey` (same action SET NULL) |
| `fk_user_accounts_voter` | `user_accounts` | foreign key ON DELETE SET NULL | changed | renamed `user_accounts_voter_id_fkey` (same action SET NULL) |
| `user_accounts_lecturer_id_fkey` | `user_accounts` | foreign key ON DELETE SET NULL | kept | delete action SET NULL |
| `user_accounts_pkey` | `user_accounts` | primary key | kept |  |
| `user_accounts_staff_id_fkey` | `user_accounts` | foreign key ON DELETE SET NULL | kept | delete action SET NULL |
| `user_sessions_pkey` | `user_sessions` | primary key | kept |  |
| `user_sessions_user_id_fkey` | `user_sessions` | foreign key ON DELETE CASCADE | kept | delete action CASCADE |
| `vote_stats_pkey` | `vote_stats` | primary key | dropped | with table `vote_stats` |
| `vote_tokens_election_id_fkey` | `vote_tokens` | foreign key ON DELETE CASCADE | dropped | with table `vote_tokens` |
| `vote_tokens_pkey` | `vote_tokens` | primary key | dropped | with table `vote_tokens` |
| `vote_tokens_tps_id_fkey` | `vote_tokens` | foreign key ON DELETE SET NULL | dropped | with table `vote_tokens` |
| `vote_tokens_voter_id_fkey` | `vote_tokens` | foreign key ON DELETE CASCADE | dropped | with table `vote_tokens` |
| `chk_voter_status_method_has_voted` | `voter_status` | check | changed | split into `chk_voter_status_voted`, `chk_voter_status_not_voted` and `chk_voter_status_tps_vote` (C15), so each rule is tested on its own |
| `voter_status_election_id_fkey` | `voter_status` | foreign key ON DELETE CASCADE | kept | delete action CASCADE |
| `voter_status_pkey` | `voter_status` | primary key | kept |  |
| `voter_status_tps_id_fkey` | `voter_status` | foreign key ON DELETE SET NULL | changed | C16: replaced by `voter_status_tps_fkey` (election_id, tps_id) ON DELETE RESTRICT |
| `voter_status_voter_id_fkey` | `voter_status` | foreign key ON DELETE CASCADE | changed | foreign key `FOREIGN KEY (voter_id) REFERENCES voters(id) ON DELETE RESTRICT` ON DELETE RESTRICT; C16: ON DELETE CASCADE becomes RESTRICT |
| `uq_voter_tps_qr_active` | `voter_tps_qr` | unique | changed | replaced by `ux_voter_tps_qr_election_voter` UNIQUE (election_id, voter_id): one row per voter and election, rotated in place; the baseline form also forbade a second inactive row |
| `uq_voter_tps_qr_token` | `voter_tps_qr` | unique | dropped | column `voter_tps_qr.qr_token` dropped (docs/tps-flow.md section 3) |
| `voter_tps_qr_election_id_fkey` | `voter_tps_qr` | foreign key ON DELETE CASCADE | kept | delete action CASCADE |
| `voter_tps_qr_pkey` | `voter_tps_qr` | primary key | kept |  |
| `voter_tps_qr_voter_id_fkey` | `voter_tps_qr` | foreign key ON DELETE CASCADE | kept | delete action CASCADE |
| `chk_voters_single_identity` | `voters` | check | kept |  |
| `voters_lecturer_id_fkey` | `voters` | foreign key ON DELETE SET NULL | kept | delete action SET NULL |
| `voters_pkey` | `voters` | primary key | kept |  |
| `voters_staff_id_fkey` | `voters` | foreign key ON DELETE SET NULL | kept | delete action SET NULL |
| `voters_student_id_fkey` | `voters` | foreign key ON DELETE SET NULL | kept | delete action SET NULL |
| `voters_voter_type_check` | `voters` | check | kept |  |
| `votes_ballot_scan_id_fkey` | `votes` | foreign key ON DELETE SET NULL | dropped | C5 |
| `votes_candidate_id_fkey` | `votes` | foreign key ON DELETE CASCADE | changed | C16: replaced by `votes_candidate_fkey` (election_id, candidate_id) to candidates (election_id, id) ON DELETE RESTRICT |
| `votes_candidate_qr_id_fkey` | `votes` | foreign key ON DELETE SET NULL | dropped | C5 |
| `votes_election_id_fkey` | `votes` | foreign key ON DELETE CASCADE | changed | foreign key `FOREIGN KEY (election_id) REFERENCES elections(id) ON DELETE RESTRICT` ON DELETE RESTRICT; ON DELETE CASCADE becomes RESTRICT: an election that holds votes cannot be deleted (and the cascade order would otherwise make the outcome depend on trigger order against the RESTRICT keys above) |
| `votes_pkey` | `votes` | primary key | kept |  |
| `votes_tps_id_fkey` | `votes` | foreign key ON DELETE SET NULL | changed | C16: replaced by `votes_tps_fkey` (election_id, tps_id) to tps (election_id, id) ON DELETE RESTRICT |

## Triggers

| Baseline trigger | Status | Note |
|---|---|---|
| `sync_lecturer_on_voter_update` on `voters` | kept | function now in public with pinned search_path (C1) |
| `sync_staff_on_voter_update` on `voters` | kept | function now in public with pinned search_path (C1) |
| `sync_student_on_voter_update` on `voters` | kept | function now in public with pinned search_path (C1) |
| `update_candidates_updated_at` on `candidates` | kept | function now in public with pinned search_path (C1) |
| `update_election_voters_updated_at` on `election_voters` | kept | function now in public with pinned search_path (C1) |
| `update_elections_updated_at` on `elections` | kept | function now in public with pinned search_path (C1) |
| `update_students_updated_at` on `students` | kept | function now in public with pinned search_path (C1) |
| `update_tps_updated_at` on `tps` | kept | function now in public with pinned search_path (C1) |
| `update_user_accounts_updated_at` on `user_accounts` | kept | function now in public with pinned search_path (C1) |
| `update_voter_status_updated_at` on `voter_status` | kept | function now in public with pinned search_path (C1) |
| `update_voters_updated_at` on `voters` | kept | function now in public with pinned search_path (C1) |

## Objects that exist only in the target

### Tables

- `account_tokens`: C11: committee-issued single-use codes, keyed digest `<key id>:<64 hex>` only (`account_tokens_code_digest_format`), purpose ACTIVATE or RESET, batch id, expiry, used, revoked, issuer. Columns: `account_tokens.id`, `account_tokens.account_id`, `account_tokens.purpose`, `account_tokens.code_digest`, `account_tokens.batch_id`, `account_tokens.issued_by_account_id`, `account_tokens.created_at`, `account_tokens.expires_at`, `account_tokens.used_at`, `account_tokens.revoked_at`.
- `admin_audit_log`: C8: actor, action, entity, metadata, request id, time; a row with `entity_type = voter` may not carry candidate keys in its metadata. Columns: `admin_audit_log.id`, `admin_audit_log.actor_account_id`, `admin_audit_log.action`, `admin_audit_log.entity_type`, `admin_audit_log.entity_id`, `admin_audit_log.metadata`, `admin_audit_log.request_id`, `admin_audit_log.created_at`.
- `auth_throttle`: C13: (bucket, key, window_start) counters. Columns: `auth_throttle.bucket`, `auth_throttle.key`, `auth_throttle.window_start`, `auth_throttle.count`, `auth_throttle.updated_at`.
- `published_groups`: C18: one row per (election, leaf): primary key (election_id, leaf_key), `leaf_key` generated as `ONLINE` or `TPS:<station id>`; `group_key` is `RESIDUAL` or the leaf's own key (`chk_published_groups_group_key`); station composite with election. Storage convention for step 23: one row for every leaf of the election (ONLINE when online voting is enabled, and every station), including leaves with no votes, so a sealed election always has rows and missing rows stay an error; when the election has fewer than five votes in total every leaf is written as `RESIDUAL`, that group has fewer than five votes, and nothing per-candidate is published (rule 4). Columns: `published_groups.election_id`, `published_groups.channel`, `published_groups.tps_id`, `published_groups.leaf_key`, `published_groups.group_key`, `published_groups.created_at`.

### Constraints

| Constraint | Table | Definition |
|---|---|---|
| `account_tokens_account_id_fkey` | `account_tokens` | foreign key `FOREIGN KEY (account_id) REFERENCES user_accounts(id) ON DELETE CASCADE` ON DELETE CASCADE |
| `account_tokens_code_digest_format` | `account_tokens` | check `CHECK ((code_digest ~ '^[A-Za-z0-9_-]{1,16}:[0-9a-f]{64}$'::text))` |
| `account_tokens_expiry_after_issue` | `account_tokens` | check `CHECK ((expires_at > created_at))` |
| `account_tokens_issued_by_account_id_fkey` | `account_tokens` | foreign key `FOREIGN KEY (issued_by_account_id) REFERENCES user_accounts(id) ON DELETE SET NULL` ON DELETE SET NULL |
| `account_tokens_pkey` | `account_tokens` | primary key `PRIMARY KEY (id)` |
| `account_tokens_purpose_check` | `account_tokens` | check `CHECK ((purpose = ANY (ARRAY['ACTIVATE'::text, 'RESET'::text])))` |
| `account_tokens_used_or_revoked` | `account_tokens` | check `CHECK (((used_at IS NULL) OR (revoked_at IS NULL)))` |
| `admin_audit_log_actor_account_id_fkey` | `admin_audit_log` | foreign key `FOREIGN KEY (actor_account_id) REFERENCES user_accounts(id) ON DELETE SET NULL` ON DELETE SET NULL |
| `admin_audit_log_pkey` | `admin_audit_log` | primary key `PRIMARY KEY (id)` |
| `chk_admin_audit_log_metadata_object` | `admin_audit_log` | check `CHECK ((jsonb_typeof(metadata) = 'object'::text))` |
| `chk_admin_audit_log_voter_rows_no_candidate` | `admin_audit_log` | check `CHECK (((entity_type IS DISTINCT FROM 'voter'::text) OR (NOT (metadata ?| ARRAY['candidate_id'::text, 'candidate_number'::text, 'candidate_name'::text, 'candidate'::text]))))` |
| `auth_throttle_count_nonnegative` | `auth_throttle` | check `CHECK ((count >= 0))` |
| `auth_throttle_pkey` | `auth_throttle` | primary key `PRIMARY KEY (bucket, key, window_start)` |
| `candidates_election_id_id_key` | `candidates` | unique `UNIQUE (election_id, id)` |
| `election_voters_tps_fkey` | `election_voters` | foreign key `FOREIGN KEY (election_id, tps_id) REFERENCES tps(election_id, id) ON DELETE SET NULL (tps_id)` ON DELETE SET NULL |
| `election_voters_voter_nim_fkey` | `election_voters` | foreign key `FOREIGN KEY (voter_id, nim) REFERENCES voters(id, nim) ON UPDATE CASCADE ON DELETE RESTRICT` ON DELETE RESTRICT |
| `chk_elections_admin_closed_not_open` | `elections` | check `CHECK (((status <> 'VOTING_OPEN'::election_status) OR (admin_closed_at IS NULL)))` |
| `chk_elections_sealed_status` | `elections` | check `CHECK (((sealed_at IS NULL) OR (status = ANY (ARRAY['VOTING_CLOSED'::election_status, 'CLOSED'::election_status, 'RECAP'::election_status, 'ARCHIVED'::election_status]))))` |
| `chk_published_groups_group_key` | `published_groups` | check `CHECK (((group_key = 'RESIDUAL'::text) OR (group_key = leaf_key)))` |
| `chk_published_groups_leaf` | `published_groups` | check `CHECK ((((channel = 'ONLINE'::vote_channel) AND (tps_id IS NULL)) OR ((channel = 'TPS'::vote_channel) AND (tps_id IS NOT NULL))))` |
| `published_groups_election_id_fkey` | `published_groups` | foreign key `FOREIGN KEY (election_id) REFERENCES elections(id) ON DELETE CASCADE` ON DELETE CASCADE |
| `published_groups_pkey` | `published_groups` | primary key `PRIMARY KEY (election_id, leaf_key)` |
| `published_groups_tps_fkey` | `published_groups` | foreign key `FOREIGN KEY (election_id, tps_id) REFERENCES tps(election_id, id) ON DELETE RESTRICT` ON DELETE RESTRICT |
| `tps_election_id_id_key` | `tps` | unique `UNIQUE (election_id, id)` |
| `chk_tps_checkins_approved` | `tps_checkins` | check `CHECK (((status <> ALL (ARRAY['APPROVED'::tps_checkin_status, 'USED'::tps_checkin_status])) OR (approved_at IS NOT NULL)))` |
| `chk_tps_checkins_cancelled_by` | `tps_checkins` | check `CHECK ((((status = 'CANCELLED'::tps_checkin_status) = (cancelled_by IS NOT NULL)) AND ((cancelled_by IS NULL) OR (cancelled_by = ANY (ARRAY['VOTER'::text, 'OPERATOR'::text, 'ONLINE_CAST'::text, 'ADMIN'::text])))))` |
| `chk_tps_checkins_ended` | `tps_checkins` | check `CHECK (((status = ANY (ARRAY['PENDING'::tps_checkin_status, 'APPROVED'::tps_checkin_status])) = (ended_at IS NULL)))` |
| `chk_tps_checkins_rejection_reason` | `tps_checkins` | check `CHECK (((rejection_reason IS NULL) OR ((length(rejection_reason) >= 1) AND (length(rejection_reason) <= 140))))` |
| `chk_tps_checkins_source` | `tps_checkins` | check `CHECK ((source = ANY (ARRAY['VOTER_SCAN'::text, 'OPERATOR_SCAN'::text, 'OPERATOR_MANUAL'::text])))` |
| `chk_tps_checkins_used` | `tps_checkins` | check `CHECK (((status = 'USED'::tps_checkin_status) = (used_at IS NOT NULL)))` |
| `tps_checkins_election_voter_fkey` | `tps_checkins` | foreign key `FOREIGN KEY (election_id, voter_id) REFERENCES election_voters(election_id, voter_id) DEFERRABLE INITIALLY DEFERRED` ON DELETE NO ACTION |
| `tps_checkins_qr_fkey` | `tps_checkins` | foreign key `FOREIGN KEY (tps_id, qr_id) REFERENCES tps_qr(tps_id, id) ON DELETE SET NULL (qr_id)` ON DELETE SET NULL |
| `tps_checkins_rejected_by_id_fkey` | `tps_checkins` | foreign key `FOREIGN KEY (rejected_by_id) REFERENCES user_accounts(id) ON DELETE SET NULL` ON DELETE SET NULL |
| `tps_checkins_tps_fkey` | `tps_checkins` | foreign key `FOREIGN KEY (election_id, tps_id) REFERENCES tps(election_id, id) ON DELETE CASCADE` ON DELETE CASCADE |
| `chk_tps_qr_secret_length` | `tps_qr` | check `CHECK ((length(secret) >= 26))` |
| `tps_qr_tps_id_id_key` | `tps_qr` | unique `UNIQUE (tps_id, id)` |
| `user_accounts_tps_id_fkey` | `user_accounts` | foreign key `FOREIGN KEY (tps_id) REFERENCES tps(id) ON DELETE SET NULL` ON DELETE SET NULL |
| `user_accounts_voter_id_fkey` | `user_accounts` | foreign key `FOREIGN KEY (voter_id) REFERENCES voters(id) ON DELETE SET NULL` ON DELETE SET NULL |
| `chk_voter_status_not_voted` | `voter_status` | check `CHECK ((has_voted OR ((voted_at IS NULL) AND (voting_method IS NULL) AND (tps_id IS NULL) AND (cast_idempotency_key_hash IS NULL))))` |
| `chk_voter_status_signature_is_path` | `voter_status` | check `CHECK (((digital_signature_path IS NULL) OR (digital_signature_path !~ '^[A-Za-z][A-Za-z0-9+.-]*://'::text)))` |
| `chk_voter_status_tps_vote` | `voter_status` | check `CHECK (((voting_method IS NULL) OR ((voting_method = 'TPS'::voting_method) AND (tps_id IS NOT NULL)) OR ((voting_method = 'ONLINE'::voting_method) AND (tps_id IS NULL))))` |
| `chk_voter_status_voted` | `voter_status` | check `CHECK (((NOT has_voted) OR ((voted_at IS NOT NULL) AND (voting_method IS NOT NULL))))` |
| `ux_voter_status_election_voter` | `voter_status` | unique `UNIQUE (election_id, voter_id)` |
| `voter_status_election_voter_fkey` | `voter_status` | foreign key `FOREIGN KEY (election_id, voter_id) REFERENCES election_voters(election_id, voter_id) DEFERRABLE INITIALLY DEFERRED` ON DELETE NO ACTION |
| `voter_status_tps_fkey` | `voter_status` | foreign key `FOREIGN KEY (election_id, tps_id) REFERENCES tps(election_id, id) ON DELETE RESTRICT` ON DELETE RESTRICT |
| `chk_voter_tps_qr_secret_length` | `voter_tps_qr` | check `CHECK ((length(secret) >= 43))` |
| `ux_voter_tps_qr_election_voter` | `voter_tps_qr` | unique `UNIQUE (election_id, voter_id)` |
| `voter_tps_qr_election_voter_fkey` | `voter_tps_qr` | foreign key `FOREIGN KEY (election_id, voter_id) REFERENCES election_voters(election_id, voter_id) ON DELETE CASCADE` ON DELETE CASCADE |
| `voters_id_nim_key` | `voters` | unique `UNIQUE (id, nim)` |
| `voters_nim_key` | `voters` | unique `UNIQUE (nim)` |
| `chk_votes_cast_at_jakarta_midnight` | `votes` | check `CHECK ((((EXTRACT(epoch FROM cast_at) + (25200)::numeric) % (86400)::numeric) = (0)::numeric))` |
| `chk_votes_channel_tps` | `votes` | check `CHECK ((((channel = 'TPS'::vote_channel) AND (tps_id IS NOT NULL)) OR ((channel = 'ONLINE'::vote_channel) AND (tps_id IS NULL))))` |
| `votes_candidate_fkey` | `votes` | foreign key `FOREIGN KEY (election_id, candidate_id) REFERENCES candidates(election_id, id) ON DELETE RESTRICT` ON DELETE RESTRICT |
| `votes_tps_fkey` | `votes` | foreign key `FOREIGN KEY (election_id, tps_id) REFERENCES tps(election_id, id) ON DELETE RESTRICT` ON DELETE RESTRICT |

### Functions and triggers

- `votes_refuse_after_seal()` with trigger `votes_refuse_after_seal` (BEFORE INSERT OR UPDATE OR DELETE on `votes`): refuses any change to a vote of an election whose `sealed_at` is set, including moving a vote into or out of it. `SET search_path = public`.
- `published_groups_refuse_after_seal()` with trigger `published_groups_refuse_after_seal` (BEFORE INSERT OR UPDATE OR DELETE on `published_groups`): the same guard for the stored groups. Rows written by the seal before `sealed_at` are allowed; deleting the election still cascades (the cascade runs after the election row is gone). Step 23's alert test, which removes the groups of a sealed election, disables this trigger inside a transaction it rolls back. `SET search_path = public`.
- `elections_sealed_immutable()` with trigger `elections_sealed_immutable` (BEFORE UPDATE on `elections`): once `sealed_at` is set it cannot change or be cleared, and `voting_start_at` / `voting_end_at` cannot move. `SET search_path = public`.
- Seal order this requires of step 23, in one transaction: take the election row `FOR UPDATE`; set the closed status if the election is still `VOTING_OPEN` (required: `chk_elections_sealed_status`), and `admin_closed_at` for an admin close; delete and reinsert the election's votes; write `published_groups`; set `sealed_at` last. Until that last write neither trigger applies. A test (`tests/schema/suite.ts`, "sealing") runs exactly this order.

### Indexes

| Index | Definition |
|---|---|
| `idx_account_tokens_account_live` | `CREATE INDEX idx_account_tokens_account_live ON public.account_tokens USING btree (account_id, purpose) WHERE ((used_at IS NULL) AND (revoked_at IS NULL))` |
| `idx_account_tokens_batch` | `CREATE INDEX idx_account_tokens_batch ON public.account_tokens USING btree (batch_id) WHERE (batch_id IS NOT NULL)` |
| `idx_admin_audit_log_actor` | `CREATE INDEX idx_admin_audit_log_actor ON public.admin_audit_log USING btree (actor_account_id) WHERE (actor_account_id IS NOT NULL)` |
| `idx_admin_audit_log_created_at` | `CREATE INDEX idx_admin_audit_log_created_at ON public.admin_audit_log USING btree (created_at)` |
| `idx_admin_audit_log_entity` | `CREATE INDEX idx_admin_audit_log_entity ON public.admin_audit_log USING btree (entity_type, entity_id)` |
| `idx_auth_throttle_window_start` | `CREATE INDEX idx_auth_throttle_window_start ON public.auth_throttle USING btree (window_start)` |
| `idx_user_sessions_previous_token_hash` | `CREATE INDEX idx_user_sessions_previous_token_hash ON public.user_sessions USING btree (previous_token_hash) WHERE (previous_token_hash IS NOT NULL)` |
| `idx_voter_status_voter` | `CREATE INDEX idx_voter_status_voter ON public.voter_status USING btree (voter_id)` |
| `ux_account_tokens_code_digest` | `CREATE UNIQUE INDEX ux_account_tokens_code_digest ON public.account_tokens USING btree (code_digest)` |
| `ux_tps_checkins_one_open` | `CREATE UNIQUE INDEX ux_tps_checkins_one_open ON public.tps_checkins USING btree (election_id, voter_id) WHERE (status = ANY (ARRAY['PENDING'::tps_checkin_status, 'APPROVED'::tps_checkin_status]))` |
| `ux_tps_qr_secret` | `CREATE UNIQUE INDEX ux_tps_qr_secret ON public.tps_qr USING btree (secret)` |
| `ux_user_accounts_voter_id` | `CREATE UNIQUE INDEX ux_user_accounts_voter_id ON public.user_accounts USING btree (voter_id) WHERE (voter_id IS NOT NULL)` |

## Voting method: one column per fact

Assumption Q3 of the plan: whether a channel is available is decided only by the election and by the voter's eligibility; every eligible voter may use either enabled channel; "exactly once" is enforced by `voter_status.has_voted`. Each fact below has exactly one column. The block between the markers is parsed by `tests/schema/suite.ts` ("voting method: one column per fact"): every listed column must exist, none may be listed twice, and every column whose type is `voting_method` or `vote_channel` must be listed.

<!-- voting-method-columns:start -->
| Fact | Column | Side | Authorisation input? |
|---|---|---|---|
| The election offers online voting | `elections.online_enabled` | election | yes |
| The election offers voting at a station | `elections.tps_enabled` | election | yes |
| A station visit needs an approved check-in | `elections.tps_require_checkin` | election | yes |
| Maximum unrevoked sessions of a voter account | `elections.online_max_sessions_per_voter` | election | yes (session limit, kept) |
| The voter may vote in this election (eligibility, and the blacklist) | `voter_status.is_eligible` | voter | yes |
| The voter's stated preferred method | `election_voters.voting_method` | voter | no (planning only) |
| The voter's preferred station | `election_voters.tps_id` | voter | no (planning only) |
| The voter has voted | `voter_status.has_voted` | voter | yes (exactly once) |
| The method the voter used | `voter_status.voting_method` | voter | no (record) |
| The station the voter used | `voter_status.tps_id` | voter | no (record) |
| The channel of a ballot | `votes.channel` | ballot | no (tally dimension) |
| The station of a ballot | `votes.tps_id` | ballot | no (tally dimension) |
| The channel of a published leaf | `published_groups.channel` | publication | no |
| The station of a published leaf | `published_groups.tps_id` | publication | no |
<!-- voting-method-columns:end -->

Dropped duplicates: `voters.voting_method`, `voters.voting_method_preference`, `voter_status.preferred_method`, `voter_status.online_allowed`, `voter_status.tps_allowed`, `elections.tps_require_ballot_qr`. The voter-side and ballot-side columns describe different things (what the voter did, and a ballot that cannot be linked to the voter) and are deliberately not joined; the seal asserts their counts agree per (channel, station).

Voter-side copies the plan keeps on purpose (not voting-method facts, listed so the reviewer sees them): `election_voters.voted_at` (copy of `voter_status.voted_at`) and `election_voters.checked_in_at` (copy of the latest check-in), written in the same transactions.

Blacklist and "voted" are not stored twice. `election_voter_status` keeps only `PENDING`, `VERIFIED` and `REJECTED` (roll verification). Go's `VOTED` is derived from `voter_status.has_voted`, and Go's `BLOCKED` (blacklist) from `voter_status.is_eligible = false`; the blacklist action of step 26 sets `is_eligible = false`, deactivates the account (`user_accounts.is_active = false`, which stops sign-in) and cancels open check-ins. The current status of a voter is `CASE WHEN NOT vs.is_eligible THEN 'BLOCKED' WHEN vs.has_voted THEN 'VOTED' ELSE ev.status END`; the ported queries answer `BLOCKED` or the stored value and report a vote as `has_voted`, because the goldens show `VERIFIED` with `has_voted: true` (step 26). A check "eligible and not blacklisted" (docs/tps-flow.md T1) is therefore the single test `voter_status.is_eligible`.

**Write contract for `status` from the admin voter forms** (owner step 26; also `docs/parity/deviations.md` DEV-V1 and DEV-V2). The SPA still offers `VOTED` and `BLOCKED` in its status selects and sends the field back when it was changed (`src/views/AdminDPTEdit.tsx:62,89,308-309`, `src/views/AdminDPTAdd.tsx:270-271`, `src/services/adminDpt.ts:34,73`). The server, on `PATCH /admin/elections/{electionID}/voters/{voterID}` and `POST /admin/elections/{electionID}/voters`:

- Only `PENDING`, `VERIFIED` or `REJECTED` is ever written to `election_voters.status`; the enum cannot hold anything else.
- A value equal to the voter's current derived status (the CASE expression above) changes nothing in the status. This covers re-saving the edit form of a voter who has voted (`VOTED`) or is blacklisted (`BLOCKED`). The other fields follow their own rule: for a voter who has voted, name, email, faculty, programme and semester answer 403 `VOTER_HAS_VOTED` (type and method can still change); for a blacklisted voter they are applied.
- `BLOCKED` for a voter who is not blacklisted (and on create) is refused with 422 on PATCH and 400 on POST (register DEV-E4), code `VALIDATION_ERROR`, `details.field = "status"`, and a message naming the blacklist action `POST /admin/elections/{electionID}/voters/{voterID}/blacklist`. The form never blacklists by itself, so the blacklist keeps its own locks, account deactivation, check-in cancellation and audit row.
- `VOTED` for a voter who has not voted (and on create) is refused with the same statuses, code and field. Only a cast sets `has_voted`.
- `PENDING`, `VERIFIED` or `REJECTED` for a voter whose derived status is `VOTED` or `BLOCKED` writes the stored verification value only; it neither unblocks nor un-votes, and the response still reports `BLOCKED` or `has_voted`. Unblocking is the unblacklist action.

## Delete actions, summarised

The five C16 references are RESTRICT. All station references are composite with `election_id`; the candidate reference of `votes` is composite too. The table below lists every foreign key of the target whose action is not CASCADE from the election, with what a delete does.

| Reference | Action | Effect |
|---|---|---|
| `votes` to `elections` | RESTRICT | an election holding votes cannot be deleted (changed from CASCADE) |
| `votes` (election_id, candidate_id) to `candidates` | RESTRICT | C16 |
| `votes` (election_id, tps_id) to `tps` | RESTRICT | C16 |
| `voter_status.voter_id` to `voters` | RESTRICT | C16 |
| `voter_status` (election_id, tps_id) to `tps` | RESTRICT | C16 |
| `voter_status` (election_id, voter_id) to `election_voters` | NO ACTION, deferrable, initially deferred | C15 pairing. Deferred so that deleting an election (both rows cascade) succeeds whatever the cascade order; deleting only the roll row while its status row remains fails at commit |
| `election_voters.voter_id` to `voters` | RESTRICT | C16 |
| `election_voters` (election_id, tps_id) to `tps` | SET NULL (tps_id) | a deleted station clears only the preference |
| `published_groups` (election_id, tps_id) to `tps` | RESTRICT | a station of a sealed election cannot be removed (it also has votes) |
| `voter_tps_qr` (election_id, voter_id) to `election_voters` | CASCADE | the QR key goes with the enrolment |
| `tps_checkins` (tps_id, qr_id) to `tps_qr` (tps_id, id) | SET NULL (qr_id) | changed from RESTRICT (cascade-order dependence); the QR must belong to the check-in's station |
| `tps_checkins` (election_id, voter_id) to `election_voters` | NO ACTION, deferrable, initially deferred | a check-in only for a voter on that election's roll; deferred for the same reason as the pairing key |
| `election_voters` (voter_id, nim) to `voters` (id, nim) | ON UPDATE CASCADE, ON DELETE RESTRICT | keeps the `nim` copy equal to the voter's |
| `tps_checkins.voter_id` to `voters` | CASCADE | kept; a voter with a status row cannot be deleted anyway |
| `tps_checkins` (election_id, tps_id) to `tps` | CASCADE | kept as the baseline; step 27 refuses station deletion once check-ins exist |
| `account_tokens.account_id`, `user_sessions.user_id` to `user_accounts` | CASCADE | codes and sessions go with the account |
| `account_tokens.issued_by_account_id`, `admin_audit_log.actor_account_id`, `tps_checkins.rejected_by_id` to `user_accounts` | SET NULL | history survives an account's removal |

Tested: deleting a candidate, a station or a voter that a vote or a voter-status row refers to fails; a vote for another election's candidate fails; deleting an election with votes fails; deleting a draft election with candidates, a station, its QR, a roll, status rows, a voter QR and an expired check-in succeeds.

## Privileges and row-level security (C9)

- `db/local/roles.sql` (PGlite and Docker only) creates `anon`, `authenticated` (NOLOGIN NOINHERIT) and `service_role` (NOLOGIN NOINHERIT BYPASSRLS); grants USAGE on schema `public` to them and to `postgres`, ALL on existing tables, sequences and functions in `public`; and sets default privileges for role `postgres` in `public` granting ALL on tables, sequences and functions to the three roles and to `postgres`. It is idempotent. It matches the grants of the `supabase/postgres` image, which gives the API roles no CREATE on `public`; a schema test grants it to exercise the revoke (step 12 compares with the real project).
- `0001` enables row-level security on every table in `public` (a `DO` block over the catalog, so the runner's bookkeeping table, created before `0001`, is included), creates no policies, revokes ALL on all tables, sequences and functions in `public` from the three roles, revokes EXECUTE on all functions from PUBLIC, revokes CREATE on `public` from the three roles, and alters the default privileges of `postgres` in `public` (tables, sequences, functions) and globally (EXECUTE on functions for PUBLIC).
- Tested on PGlite and on Docker postgres:17: before `0001`, the bootstrap has granted the runner's table to all three roles and three default-privilege entries exist; after it, each role holds no privilege on any table, sequence or function, and under `SET ROLE` every SELECT, INSERT, UPDATE, DELETE, `nextval`, function call and CREATE TABLE is refused with 42501; a scratch second migration's table, sequences and function are equally inaccessible.
- Later migrations must enable row-level security on the tables they create; the drift check of step 11 and the RLS test above fail otherwise.

## Deviations from the plan's wording, and open questions

1. **Admin attribution on candidates dropped.** `candidates.updated_by_admin_id`, `candidates.deleted_by_admin_id` and `candidate_media.created_by_admin_id` are not in the target. With them, the candidate tables would hold a reference to `user_accounts`, which the catalog rule must treat as voter-identifying (an account row may be a voter's). Go returns `deleted_by_admin_id` and `created_by_admin_id` (omitempty) in some admin responses; steps 25 and 13 register the deviation and record the actor in `admin_audit_log`. Alternative if the reviewer prefers: keep the columns and give the catalog test an explicit, reviewed allow-list for `*_admin_id` references from candidate tables.
2. **`votes.election_id` is RESTRICT** (baseline CASCADE), beyond the five references C16 names; without it, deleting an election with votes would succeed or fail depending on trigger order.
3. **`tps_checkins.qr_id` is SET NULL** (baseline RESTRICT), for the same reason, and composite with `tps_id`.
4. **The pairing keys are deferrable, initially deferred**: `voter_status_election_voter_fkey` and `tps_checkins_election_voter_fkey`. An application transaction that deletes a roll row must delete the status row (and check-ins) in the same transaction (the lock table already orders `voter_status` before `election_voters`).
5. **`tps_checkin_status` loses `VOTED`; `election_voter_status` loses `VOTED` and `BLOCKED`** (derived, see the voting-method section). Go's admin statistics and list filters that name these values are ported to the derived form.
6. **TPS spec (docs/tps-flow.md) columns**: added `tps_checkins.source`, `rejected_by_id`, `cancelled_by`, `used_at`, `ended_at`; `expires_at` made NOT NULL; `voted_at` dropped; `tps_qr.qr_token` renamed `secret`; `voter_tps_qr` reshaped to one row per enrolled (election, voter) with `secret`, keyed to `election_voters`. The spec names `approved_by` and `reject_reason`; the target keeps Go's `approved_by_id` and `rejection_reason` names and adds `rejected_by_id` in the same style.
7. **Ids are identity columns**, not serial sequences; the target seed inserting explicit ids must reset them with `setval(pg_get_serial_sequence(...))`, which works for identity columns.
8. **Sealing guards** (momus round 1, suggestion a): triggers `votes_refuse_after_seal` and `elections_sealed_immutable`, and `chk_elections_sealed_status`. Step 23's seal must set `sealed_at` as its last write (see "Functions and triggers"). A test that needs to tamper with a sealed election (for example deleting its `published_groups` to provoke the alert) does so as the table owner with the trigger disabled inside a rolled-back transaction; `published_groups` is guarded by `published_groups_refuse_after_seal` (see C17).
9. **`elections.admin_closed_at`** (momus round 1, item 1) records an admin close; the lazy status update never writes it.
10. **Email uniqueness is case-insensitive** (`lower(email)`, momus round 1, suggestion b); comparisons in the import preview should use `lower()` too so they hit the index.
11. **`election_voters.nim`** stays as a copy and is tied to `voters.nim` by `election_voters_voter_nim_fkey` with ON UPDATE CASCADE (suggestion d). Changing a voter's NIM therefore also updates that voter's roll rows; the lock table's "single-voter edit" row already locks the voter, and the cascade touches only that voter's `election_voters` rows.
12. **`ON DELETE SET NULL (column)`** (on `election_voters_tps_fkey` and `tps_checkins_qr_fkey`) needs PostgreSQL 15 or later; the Supabase project's version is checked in step 12.
13. **0001 fails if any API role keeps a privilege** in `public` (final `DO` block, suggestion g). On Supabase this also catches default privileges of a role this file does not alter (for example `supabase_admin`), which step 12 then fixes by a reviewed change, not by editing an applied file.
14. **Suggestion (e)** of momus round 1 was skipped as instructed.
15. **Catalog rule**: `auth_throttle` counts as voter-side (its key holds identifiers), suggestion f.

## How this document is checked

- `tests/schema/suite.ts` parses the voting-method block above against the catalog.
- `tests/schema/diff-doc.test.ts` reads `db/baseline/schema.sql` and fails if any baseline type, function, table, column (as `table.column`), sequence, index, constraint or trigger name is missing from this file, or if any row is left unresolved.
