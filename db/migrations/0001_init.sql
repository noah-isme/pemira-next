-- 0001_init.sql: target schema of the Next.js app (plan step 10).
--
-- Derived from the oracle baseline db/baseline/schema.sql with corrections C1 to C18 of
-- .plans/nextjs-rewrite.md. Every difference from the baseline is listed in
-- docs/parity/schema-target-diff.md.
--
-- Rules for this file:
--   * Plain SQL only (no psql meta-commands); the runner (scripts/db/migrate.mjs) applies it in one
--     transaction, so it contains no BEGIN/COMMIT.
--   * Immutable once applied anywhere: a later change is a new numbered file.
--   * Everything lives in public (C1). No object here depends on the session search_path except
--     through the pinned search_path of the trigger functions.
--   * Applied by the role that owns the schema (postgres on PGlite, Docker and Supabase). Locally the
--     runner applies db/local/roles.sql first, so the revokes at the end run against the same grants
--     Supabase starts with.

-- ---------------------------------------------------------------------------------------------
-- Types (C1: moved from myschema to public; C5: ballot_scan_status dropped; C15: CANCELLED added)
-- ---------------------------------------------------------------------------------------------

CREATE TYPE public.academic_status AS ENUM ('ACTIVE', 'GRADUATED', 'ON_LEAVE', 'DROPPED', 'INACTIVE');

CREATE TYPE public.candidate_status AS ENUM (
    'PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN', 'PUBLISHED', 'DRAFT', 'HIDDEN', 'ARCHIVED'
);

CREATE TYPE public.election_status AS ENUM (
    'DRAFT', 'REGISTRATION', 'CAMPAIGN', 'VOTING_OPEN', 'CLOSED', 'ARCHIVED',
    'VERIFICATION', 'QUIET_PERIOD', 'VOTING_CLOSED', 'RECAP'
);

-- The baseline's VOTED and BLOCKED values are dropped (C14): whether a voter has voted is
-- voter_status.has_voted, and whether a voter may vote (blacklist) is voter_status.is_eligible
-- (sign-in additionally user_accounts.is_active). List queries derive "voted" and "blocked" from those.
CREATE TYPE public.election_voter_status AS ENUM ('PENDING', 'VERIFIED', 'REJECTED');

-- The check-in state machine of the plan: PENDING, APPROVED, REJECTED, EXPIRED, CANCELLED, USED.
-- The baseline's VOTED value duplicated USED and is dropped.
CREATE TYPE public.tps_checkin_status AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'USED', 'EXPIRED', 'CANCELLED');

CREATE TYPE public.tps_status AS ENUM ('DRAFT', 'ACTIVE', 'CLOSED');

CREATE TYPE public.user_role AS ENUM (
    'ADMIN', 'PANITIA', 'KETUA_TPS', 'OPERATOR_PANEL', 'VIEWER', 'STUDENT',
    'TPS_OPERATOR', 'SUPER_ADMIN', 'LECTURER', 'STAFF'
);

-- vote_channel is the ballot-side dimension (votes.channel, published_groups.channel);
-- voting_method is the voter-side record and preference. Same labels, different sides.
CREATE TYPE public.vote_channel AS ENUM ('ONLINE', 'TPS');

CREATE TYPE public.voting_method AS ENUM ('ONLINE', 'TPS');

-- ---------------------------------------------------------------------------------------------
-- Trigger functions (C1: search_path pinned)
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION public.update_updated_at_column() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = public
    AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;

CREATE FUNCTION public.sync_student_from_voter() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = public
    AS $$
BEGIN
    IF NEW.student_id IS NOT NULL THEN
        UPDATE students
        SET
            faculty_code = NEW.faculty_code,
            program_code = NEW.study_program_code,
            cohort_year = NEW.cohort_year,
            class_label = NEW.class_label,
            updated_at = NOW()
        WHERE id = NEW.student_id;
    END IF;
    RETURN NEW;
END;
$$;

CREATE FUNCTION public.sync_lecturer_from_voter() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = public
    AS $$
BEGIN
    IF NEW.lecturer_id IS NOT NULL THEN
        UPDATE lecturers
        SET
            faculty_code = NEW.faculty_code,
            department_code = COALESCE(NEW.study_program_code, department_code),
            position = COALESCE(NEW.class_label, position),
            updated_at = NOW()
        WHERE id = NEW.lecturer_id;
    END IF;
    RETURN NEW;
END;
$$;

CREATE FUNCTION public.sync_staff_from_voter() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = public
    AS $$
BEGIN
    IF NEW.staff_id IS NOT NULL THEN
        UPDATE staff_members
        SET
            unit_code = NEW.faculty_code,
            unit_name = NEW.faculty_name,
            position = COALESCE(NEW.class_label, position),
            updated_at = NOW()
        WHERE id = NEW.staff_id;
    END IF;
    RETURN NEW;
END;
$$;

-- Sealing guards. The seal transaction of step 23, in this order: takes FOR UPDATE on the election;
-- sets the closed status if the election is still VOTING_OPEN (sealing an open election is refused by
-- chk_elections_sealed_status); deletes and reinserts the election's votes; writes published_groups; and
-- sets elections.sealed_at LAST. Until that final UPDATE the guards below do not apply, so the whole seal
-- runs inside one transaction. Once sealed_at is set:
--   * no vote of the election can be inserted, updated or deleted (votes_refuse_after_seal);
--   * no published_groups row of the election can be inserted, updated or deleted
--     (published_groups_refuse_after_seal); a test that must remove them (step 23's alert test) disables
--     that trigger inside a transaction it rolls back. Deleting the election itself still cascades,
--     because the cascade runs after the election row is gone;
--   * sealed_at cannot change or be cleared, and the voting window cannot move (elections_sealed_immutable);
--     reopening is also refused by chk_elections_sealed_status.
CREATE FUNCTION public.votes_refuse_after_seal() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = public
    AS $$
DECLARE
    eid bigint;
BEGIN
    IF TG_OP = 'DELETE' THEN
        eid := OLD.election_id;
    ELSE
        eid := NEW.election_id;
    END IF;
    IF EXISTS (SELECT 1 FROM elections WHERE id = eid AND sealed_at IS NOT NULL)
       OR (TG_OP = 'UPDATE' AND EXISTS (SELECT 1 FROM elections WHERE id = OLD.election_id AND sealed_at IS NOT NULL)) THEN
        RAISE EXCEPTION 'votes of sealed election % cannot be changed', eid
            USING ERRCODE = 'P0001', HINT = 'pemira:election_sealed';
    END IF;
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$$;

CREATE FUNCTION public.published_groups_refuse_after_seal() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = public
    AS $$
DECLARE
    eid bigint;
BEGIN
    IF TG_OP = 'DELETE' THEN
        eid := OLD.election_id;
    ELSE
        eid := NEW.election_id;
    END IF;
    IF EXISTS (SELECT 1 FROM elections WHERE id = eid AND sealed_at IS NOT NULL)
       OR (TG_OP = 'UPDATE' AND EXISTS (SELECT 1 FROM elections WHERE id = OLD.election_id AND sealed_at IS NOT NULL)) THEN
        RAISE EXCEPTION 'published groups of sealed election % cannot be changed', eid
            USING ERRCODE = 'P0001', HINT = 'pemira:election_sealed';
    END IF;
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$$;

CREATE FUNCTION public.elections_sealed_immutable() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = public
    AS $$
BEGIN
    IF OLD.sealed_at IS NOT NULL AND (
           NEW.sealed_at IS DISTINCT FROM OLD.sealed_at
        OR NEW.voting_start_at IS DISTINCT FROM OLD.voting_start_at
        OR NEW.voting_end_at IS DISTINCT FROM OLD.voting_end_at) THEN
        RAISE EXCEPTION 'election % is sealed: its seal and voting window cannot change', OLD.id
            USING ERRCODE = 'P0001', HINT = 'pemira:election_sealed';
    END IF;
    RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------------------------
-- Master data
-- ---------------------------------------------------------------------------------------------

CREATE TABLE public.faculties (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    code text NOT NULL,
    name text NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT faculties_code_key UNIQUE (code)
);

CREATE TABLE public.study_programs (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    faculty_id bigint NOT NULL REFERENCES public.faculties (id) ON DELETE CASCADE,
    code text NOT NULL,
    name text NOT NULL,
    level text NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX ux_study_programs_faculty_code ON public.study_programs USING btree (faculty_id, code);

CREATE TABLE public.lecturer_units (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    code text NOT NULL,
    name text NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT lecturer_units_code_key UNIQUE (code)
);

CREATE TABLE public.lecturer_positions (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    category text NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT lecturer_positions_category_check CHECK (category = ANY (ARRAY['FUNGSIONAL'::text, 'STRUKTURAL'::text]))
);
CREATE UNIQUE INDEX ux_lecturer_positions_code ON public.lecturer_positions USING btree (category, code);

CREATE TABLE public.staff_units (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    code text NOT NULL,
    name text NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT staff_units_code_key UNIQUE (code)
);

CREATE TABLE public.staff_positions (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    code text NOT NULL,
    name text NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT staff_positions_code_key UNIQUE (code)
);

-- ---------------------------------------------------------------------------------------------
-- Identity tables
-- ---------------------------------------------------------------------------------------------

CREATE TABLE public.students (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    nim text NOT NULL,
    name text NOT NULL,
    faculty_code text,
    program_code text,
    cohort_year integer,
    class_label text,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    CONSTRAINT students_nim_key UNIQUE (nim)
);
CREATE INDEX idx_students_cohort ON public.students USING btree (cohort_year);
CREATE INDEX idx_students_faculty ON public.students USING btree (faculty_code, program_code);
-- idx_students_nim of the baseline is dropped: it duplicated the unique index of students_nim_key.

CREATE TABLE public.lecturers (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    nidn text NOT NULL,
    name text NOT NULL,
    email text,
    faculty_code text,
    faculty_name text,
    department_code text,
    department_name text,
    "position" text,
    employment_status text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    unit_id bigint REFERENCES public.lecturer_units (id) ON DELETE SET NULL,
    position_id bigint REFERENCES public.lecturer_positions (id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX ux_lecturers_nidn ON public.lecturers USING btree (nidn);
CREATE INDEX idx_lecturers_department ON public.lecturers USING btree (department_code);
CREATE INDEX idx_lecturers_faculty ON public.lecturers USING btree (faculty_code);

CREATE TABLE public.staff_members (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    nip text NOT NULL,
    name text NOT NULL,
    email text,
    unit_code text,
    unit_name text,
    "position" text,
    employment_status text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    unit_id bigint REFERENCES public.staff_units (id) ON DELETE SET NULL,
    position_id bigint REFERENCES public.staff_positions (id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX ux_staff_members_nip ON public.staff_members USING btree (nip);
CREATE INDEX idx_staff_members_unit ON public.staff_members USING btree (unit_code);

-- voters: C2 (nim unique), C14 (voting_method and voting_method_preference dropped).
CREATE TABLE public.voters (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    nim text NOT NULL,
    name text NOT NULL,
    email text,
    faculty_code text,
    faculty_name text,
    study_program_code text,
    study_program_name text,
    cohort_year integer,
    class_label text,
    academic_status public.academic_status DEFAULT 'ACTIVE'::public.academic_status NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    voter_type text DEFAULT 'STUDENT'::text,
    phone character varying(20),
    photo_url text,
    bio text,
    student_id bigint REFERENCES public.students (id) ON DELETE SET NULL,
    lecturer_id bigint REFERENCES public.lecturers (id) ON DELETE SET NULL,
    staff_id bigint REFERENCES public.staff_members (id) ON DELETE SET NULL,
    semester integer,
    CONSTRAINT voters_nim_key UNIQUE (nim),
    CONSTRAINT voters_id_nim_key UNIQUE (id, nim),
    CONSTRAINT chk_voters_single_identity CHECK (
        ((CASE WHEN student_id IS NOT NULL THEN 1 ELSE 0 END)
       + (CASE WHEN lecturer_id IS NOT NULL THEN 1 ELSE 0 END)
       + (CASE WHEN staff_id IS NOT NULL THEN 1 ELSE 0 END)) <= 1
    ),
    CONSTRAINT voters_voter_type_check CHECK (voter_type = ANY (ARRAY['STUDENT'::text, 'LECTURER'::text, 'STAFF'::text]))
);
CREATE INDEX idx_voters_academic_status ON public.voters USING btree (academic_status);
CREATE INDEX idx_voters_email ON public.voters USING btree (email);
CREATE INDEX idx_voters_semester ON public.voters USING btree (semester) WHERE (semester IS NOT NULL);
CREATE INDEX idx_voters_student_id ON public.voters USING btree (student_id);
CREATE INDEX idx_voters_updated_at ON public.voters USING btree (updated_at);

-- ---------------------------------------------------------------------------------------------
-- Elections, stations, candidates
-- ---------------------------------------------------------------------------------------------

-- elections: C5 (tps_require_ballot_qr dropped), C17 (sealed_at). admin_closed_at is set only by the
-- admin close action (the lazy status update never writes it; voting_end_at stays the schedule), so the
-- automatic seal can tell "closed by an admin" from "past the scheduled end". A sealed election is in a
-- closed state (chk_elections_sealed_status), and its seal and voting window never change again
-- (trigger elections_sealed_immutable). An open election has no admin close (chk_elections_admin_closed_not_open):
-- reopening an unsealed election to extend voting clears admin_closed_at in the same UPDATE.
CREATE TABLE public.elections (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    code text NOT NULL,
    name text NOT NULL,
    year integer NOT NULL,
    status public.election_status DEFAULT 'DRAFT'::public.election_status NOT NULL,
    online_enabled boolean DEFAULT true NOT NULL,
    tps_enabled boolean DEFAULT true NOT NULL,
    registration_start_at timestamp with time zone,
    registration_end_at timestamp with time zone,
    campaign_start_at timestamp with time zone,
    campaign_end_at timestamp with time zone,
    voting_start_at timestamp with time zone,
    voting_end_at timestamp with time zone,
    recap_start_at timestamp with time zone,
    recap_end_at timestamp with time zone,
    description text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    verification_start_at timestamp with time zone,
    verification_end_at timestamp with time zone,
    quiet_start_at timestamp with time zone,
    quiet_end_at timestamp with time zone,
    announcement_at timestamp with time zone,
    finished_at timestamp with time zone,
    academic_year text,
    current_phase text,
    online_login_url text,
    online_max_sessions_per_voter integer,
    tps_require_checkin boolean DEFAULT true,
    tps_max integer,
    slug text,
    admin_closed_at timestamp with time zone,
    sealed_at timestamp with time zone,
    CONSTRAINT chk_elections_sealed_status CHECK (
        sealed_at IS NULL
        OR status = ANY (ARRAY['VOTING_CLOSED'::public.election_status, 'CLOSED'::public.election_status,
                               'RECAP'::public.election_status, 'ARCHIVED'::public.election_status])
    ),
    CONSTRAINT chk_elections_admin_closed_not_open CHECK (
        status <> 'VOTING_OPEN'::public.election_status OR admin_closed_at IS NULL
    ),
    CONSTRAINT chk_election_mode_enabled CHECK ((online_enabled = true) OR (tps_enabled = true))
);
CREATE UNIQUE INDEX ux_elections_code ON public.elections USING btree (code);
CREATE UNIQUE INDEX ux_elections_slug ON public.elections USING btree (slug) WHERE (slug IS NOT NULL);
CREATE INDEX idx_elections_announcement_at ON public.elections USING btree (announcement_at);
CREATE INDEX idx_elections_finished_at ON public.elections USING btree (finished_at);
CREATE INDEX idx_elections_quiet_range ON public.elections USING btree (quiet_start_at, quiet_end_at);
CREATE INDEX idx_elections_status ON public.elections USING btree (status);
CREATE INDEX idx_elections_verification_range ON public.elections USING btree (verification_start_at, verification_end_at);
CREATE INDEX idx_elections_year ON public.elections USING btree (year);

-- tps: (election_id, id) is unique so that every station reference can be composite (C16).
CREATE TABLE public.tps (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    election_id bigint NOT NULL REFERENCES public.elections (id) ON DELETE CASCADE,
    code text NOT NULL,
    name text NOT NULL,
    location text NOT NULL,
    status public.tps_status DEFAULT 'DRAFT'::public.tps_status NOT NULL,
    voting_date date NOT NULL,
    open_time time without time zone NOT NULL,
    close_time time without time zone NOT NULL,
    capacity_estimate integer,
    area_faculty_id bigint,
    pic_name text,
    pic_phone text,
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT tps_election_id_id_key UNIQUE (election_id, id)
);
CREATE UNIQUE INDEX ux_tps_election_code ON public.tps USING btree (election_id, code);
CREATE INDEX idx_tps_status ON public.tps USING btree (status);
-- idx_tps_election of the baseline is dropped: tps_election_id_id_key and ux_tps_election_code lead with election_id.

-- tps_qr: the station QR (docs/tps-flow.md section 4: PEMIRA|S1|<tps_code>|<secret>). The secret is
-- stored readable so the committee can reprint a poster; rotation deactivates the old row and inserts
-- a new one in one transaction. Baseline column qr_token is renamed secret.
CREATE TABLE public.tps_qr (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    tps_id bigint NOT NULL REFERENCES public.tps (id) ON DELETE CASCADE,
    secret text NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    rotated_at timestamp with time zone,
    CONSTRAINT tps_qr_tps_id_id_key UNIQUE (tps_id, id),
    CONSTRAINT chk_tps_qr_secret_length CHECK (length(secret) >= 26)
);
CREATE UNIQUE INDEX ux_tps_active_qr ON public.tps_qr USING btree (tps_id) WHERE (is_active = true);
CREATE UNIQUE INDEX ux_tps_qr_secret ON public.tps_qr USING btree (secret);
CREATE INDEX idx_tps_qr_active_tps ON public.tps_qr USING btree (tps_id, is_active);

-- candidates: (election_id, id) unique for the composite reference from votes (C16).
-- updated_by_admin_id and deleted_by_admin_id are dropped: a reference to user_accounts would make
-- the candidate table hold an account-identifying column (see the catalog rule); who changed a
-- candidate is recorded in admin_audit_log (C8).
CREATE TABLE public.candidates (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    election_id bigint NOT NULL REFERENCES public.elections (id) ON DELETE CASCADE,
    number integer NOT NULL,
    vision text,
    photo_url text,
    status public.candidate_status DEFAULT 'DRAFT'::public.candidate_status NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    name text NOT NULL,
    short_bio text DEFAULT ''::text,
    long_bio text DEFAULT ''::text,
    tagline text DEFAULT ''::text,
    faculty_name text DEFAULT ''::text,
    study_program_name text DEFAULT ''::text,
    cohort_year integer,
    missions jsonb DEFAULT '[]'::jsonb,
    main_programs jsonb DEFAULT '[]'::jsonb,
    media jsonb DEFAULT '{}'::jsonb,
    social_links jsonb DEFAULT '[]'::jsonb,
    photo_media_id uuid,
    deleted_at timestamp with time zone,
    CONSTRAINT candidates_election_id_id_key UNIQUE (election_id, id)
);
CREATE UNIQUE INDEX ux_candidates_election_number ON public.candidates USING btree (election_id, number);
CREATE INDEX idx_candidates_deleted_at ON public.candidates USING btree (deleted_at);
CREATE INDEX idx_candidates_status ON public.candidates USING btree (status);
-- idx_candidates_election of the baseline is dropped: candidates_election_id_id_key leads with election_id.

-- candidate_media: C6 (data bytea dropped, storage_path required); created_by_admin_id dropped as above.
CREATE TABLE public.candidate_media (
    id uuid NOT NULL PRIMARY KEY,
    candidate_id bigint NOT NULL REFERENCES public.candidates (id) ON DELETE CASCADE,
    slot text NOT NULL,
    file_name text NOT NULL,
    content_type text NOT NULL,
    size_bytes bigint NOT NULL,
    storage_path text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT candidate_media_slot_check CHECK (slot = ANY (ARRAY['profile'::text, 'poster'::text, 'photo_extra'::text, 'pdf_program'::text, 'pdf_visimisi'::text]))
);
CREATE INDEX idx_candidate_media_candidate ON public.candidate_media USING btree (candidate_id);
CREATE UNIQUE INDEX ux_candidate_media_profile ON public.candidate_media USING btree (candidate_id) WHERE (slot = 'profile'::text);

ALTER TABLE public.candidates
    ADD CONSTRAINT candidates_photo_media_id_fkey FOREIGN KEY (photo_media_id) REFERENCES public.candidate_media (id) ON DELETE SET NULL;

-- ---------------------------------------------------------------------------------------------
-- Accounts (C11)
-- ---------------------------------------------------------------------------------------------

-- user_accounts: password_hash nullable (accounts created by the import have none until activated),
-- activated_at added, email nullable and unique, case-insensitively, only over non-null values.
CREATE TABLE public.user_accounts (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    username text NOT NULL,
    email text,
    password_hash text,
    full_name text NOT NULL,
    role public.user_role DEFAULT 'VIEWER'::public.user_role NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    lecturer_id bigint REFERENCES public.lecturers (id) ON DELETE SET NULL,
    staff_id bigint REFERENCES public.staff_members (id) ON DELETE SET NULL,
    voter_id bigint REFERENCES public.voters (id) ON DELETE SET NULL,
    tps_id bigint REFERENCES public.tps (id) ON DELETE SET NULL,
    last_login_at timestamp with time zone,
    login_count integer DEFAULT 0,
    activated_at timestamp with time zone
);
CREATE UNIQUE INDEX ux_user_accounts_username ON public.user_accounts USING btree (username);
CREATE UNIQUE INDEX ux_user_accounts_email ON public.user_accounts USING btree (lower(email)) WHERE (email IS NOT NULL);
CREATE UNIQUE INDEX ux_user_accounts_voter_id ON public.user_accounts USING btree (voter_id) WHERE (voter_id IS NOT NULL);
CREATE INDEX idx_user_accounts_last_login ON public.user_accounts USING btree (last_login_at);
CREATE INDEX idx_user_accounts_lecturer_id ON public.user_accounts USING btree (lecturer_id) WHERE (lecturer_id IS NOT NULL);
CREATE INDEX idx_user_accounts_role ON public.user_accounts USING btree (role);
CREATE INDEX idx_user_accounts_staff_id ON public.user_accounts USING btree (staff_id) WHERE (staff_id IS NOT NULL);
CREATE INDEX idx_user_accounts_tps_id ON public.user_accounts USING btree (tps_id) WHERE (tps_id IS NOT NULL);

-- user_sessions: previous_token_hash and rotated_at carry the refresh rotation's 10-second grace window.
CREATE TABLE public.user_sessions (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES public.user_accounts (id) ON DELETE CASCADE,
    refresh_token_hash text NOT NULL,
    user_agent text,
    ip_address inet,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    previous_token_hash text,
    rotated_at timestamp with time zone
);
CREATE UNIQUE INDEX ux_user_sessions_token_hash ON public.user_sessions USING btree (refresh_token_hash) WHERE (revoked_at IS NULL);
CREATE INDEX idx_user_sessions_previous_token_hash ON public.user_sessions USING btree (previous_token_hash) WHERE (previous_token_hash IS NOT NULL);
CREATE INDEX idx_user_sessions_expires_at ON public.user_sessions USING btree (expires_at) WHERE (revoked_at IS NULL);
CREATE INDEX idx_user_sessions_user ON public.user_sessions USING btree (user_id);

-- account_tokens: committee-issued single-use activation and reset codes. Only a keyed digest
-- (HMAC-SHA-256 under ACCOUNT_CODE_PEPPER, prefixed with the key id) is stored.
CREATE TABLE public.account_tokens (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    account_id bigint NOT NULL REFERENCES public.user_accounts (id) ON DELETE CASCADE,
    purpose text NOT NULL,
    code_digest text NOT NULL,
    batch_id uuid,
    issued_by_account_id bigint REFERENCES public.user_accounts (id) ON DELETE SET NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    revoked_at timestamp with time zone,
    CONSTRAINT account_tokens_purpose_check CHECK (purpose = ANY (ARRAY['ACTIVATE'::text, 'RESET'::text])),
    CONSTRAINT account_tokens_code_digest_format CHECK (code_digest ~ '^[A-Za-z0-9_-]{1,16}:[0-9a-f]{64}$'),
    CONSTRAINT account_tokens_expiry_after_issue CHECK (expires_at > created_at),
    CONSTRAINT account_tokens_used_or_revoked CHECK (used_at IS NULL OR revoked_at IS NULL)
);
CREATE UNIQUE INDEX ux_account_tokens_code_digest ON public.account_tokens USING btree (code_digest);
CREATE INDEX idx_account_tokens_account_live ON public.account_tokens USING btree (account_id, purpose) WHERE (used_at IS NULL AND revoked_at IS NULL);
CREATE INDEX idx_account_tokens_batch ON public.account_tokens USING btree (batch_id) WHERE (batch_id IS NOT NULL);

-- auth_throttle (C13): fixed-window counters, incremented atomically before any verification.
CREATE TABLE public.auth_throttle (
    bucket text NOT NULL,
    key text NOT NULL,
    window_start timestamp with time zone NOT NULL,
    count integer DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT auth_throttle_pkey PRIMARY KEY (bucket, key, window_start),
    CONSTRAINT auth_throttle_count_nonnegative CHECK (count >= 0)
);
CREATE INDEX idx_auth_throttle_window_start ON public.auth_throttle USING btree (window_start);

-- ---------------------------------------------------------------------------------------------
-- Election roll and voter-side state
-- ---------------------------------------------------------------------------------------------

-- election_voters: voting_method is the voter's stated preference and tps_id the preferred station;
-- neither is an authorisation input (C14). voted_at and checked_in_at are voter-side copies written
-- in the same transactions as voter_status / tps_checkins. The station reference is composite (C16).
-- nim is a copy of voters.nim kept for the ported list queries; the composite key (voter_id, nim) with
-- ON UPDATE CASCADE keeps it equal to the voter's.
CREATE TABLE public.election_voters (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    election_id bigint NOT NULL REFERENCES public.elections (id) ON DELETE CASCADE,
    voter_id bigint NOT NULL REFERENCES public.voters (id) ON DELETE RESTRICT,
    nim text NOT NULL,
    status public.election_voter_status DEFAULT 'PENDING'::public.election_voter_status NOT NULL,
    voting_method public.voting_method DEFAULT 'ONLINE'::public.voting_method NOT NULL,
    tps_id bigint,
    checked_in_at timestamp with time zone,
    voted_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ux_election_voters_election_voter UNIQUE (election_id, voter_id),
    CONSTRAINT election_voters_voter_nim_fkey FOREIGN KEY (voter_id, nim)
        REFERENCES public.voters (id, nim) ON UPDATE CASCADE ON DELETE RESTRICT,
    CONSTRAINT election_voters_tps_fkey FOREIGN KEY (election_id, tps_id)
        REFERENCES public.tps (election_id, id) ON DELETE SET NULL (tps_id)
);
CREATE UNIQUE INDEX ux_election_voters_election_nim ON public.election_voters USING btree (election_id, nim);
CREATE INDEX idx_election_voters_status ON public.election_voters USING btree (election_id, status);
CREATE INDEX idx_election_voters_voter ON public.election_voters USING btree (voter_id);
-- idx_election_voters_election of the baseline is dropped: ux_election_voters_election_voter leads with election_id.

-- voter_status (C7, C12, C14, C15, C16): the record of what happened.
--   * one row per (election, voter), paired with its election_voters row;
--   * has_voted implies voted_at and voting_method; not voted implies none of the cast columns;
--   * a TPS vote names its station, an online vote names none;
--   * digital_signature_path is an object path in a private bucket, never a URL;
--   * cast_idempotency_key_hash is the hash of the client's cast idempotency key. No receipt is stored.
CREATE TABLE public.voter_status (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    election_id bigint NOT NULL REFERENCES public.elections (id) ON DELETE CASCADE,
    voter_id bigint NOT NULL REFERENCES public.voters (id) ON DELETE RESTRICT,
    is_eligible boolean DEFAULT true NOT NULL,
    has_voted boolean DEFAULT false NOT NULL,
    voting_method public.voting_method,
    tps_id bigint,
    voted_at timestamp with time zone,
    cast_idempotency_key_hash text,
    digital_signature_path text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ux_voter_status_election_voter UNIQUE (election_id, voter_id),
    CONSTRAINT voter_status_election_voter_fkey FOREIGN KEY (election_id, voter_id)
        REFERENCES public.election_voters (election_id, voter_id) ON DELETE NO ACTION
        DEFERRABLE INITIALLY DEFERRED,
    CONSTRAINT voter_status_tps_fkey FOREIGN KEY (election_id, tps_id)
        REFERENCES public.tps (election_id, id) ON DELETE RESTRICT,
    CONSTRAINT chk_voter_status_voted CHECK ((NOT has_voted) OR (voted_at IS NOT NULL AND voting_method IS NOT NULL)),
    CONSTRAINT chk_voter_status_not_voted CHECK (has_voted OR (voted_at IS NULL AND voting_method IS NULL AND tps_id IS NULL AND cast_idempotency_key_hash IS NULL)),
    CONSTRAINT chk_voter_status_tps_vote CHECK (
        voting_method IS NULL
        OR (voting_method = 'TPS'::public.voting_method AND tps_id IS NOT NULL)
        OR (voting_method = 'ONLINE'::public.voting_method AND tps_id IS NULL)
    ),
    CONSTRAINT chk_voter_status_signature_is_path CHECK (digital_signature_path IS NULL OR digital_signature_path !~ '^[A-Za-z][A-Za-z0-9+.-]*://')
);
CREATE INDEX idx_voter_status_election_has_voted ON public.voter_status USING btree (election_id, has_voted);
CREATE INDEX idx_voter_status_voter ON public.voter_status USING btree (voter_id);

-- tps_checkins (C15, C16, docs/tps-flow.md section 2): composite station reference; at most one
-- PENDING or APPROVED check-in per voter per election; CANCELLED status; source, cancelled_by,
-- rejected_by_id, used_at and ended_at for the state machine. expires_at is always set (PENDING
-- 10 minutes, APPROVED 15 minutes capped at the voting end). No candidate or vote reference.
-- The station QR used must be one of that station's (tps_checkins_qr_fkey); the voter must be on the
-- election's roll (tps_checkins_election_voter_fkey, deferred like the voter_status pairing).
CREATE TABLE public.tps_checkins (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    election_id bigint NOT NULL REFERENCES public.elections (id) ON DELETE CASCADE,
    tps_id bigint NOT NULL,
    qr_id bigint,
    voter_id bigint NOT NULL REFERENCES public.voters (id) ON DELETE CASCADE,
    status public.tps_checkin_status DEFAULT 'PENDING'::public.tps_checkin_status NOT NULL,
    source text NOT NULL,
    scan_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    approved_at timestamp with time zone,
    approved_by_id bigint REFERENCES public.user_accounts (id) ON DELETE SET NULL,
    rejected_by_id bigint REFERENCES public.user_accounts (id) ON DELETE SET NULL,
    rejection_reason text,
    cancelled_by text,
    used_at timestamp with time zone,
    ended_at timestamp with time zone,
    CONSTRAINT tps_checkins_tps_fkey FOREIGN KEY (election_id, tps_id)
        REFERENCES public.tps (election_id, id) ON DELETE CASCADE,
    CONSTRAINT tps_checkins_qr_fkey FOREIGN KEY (tps_id, qr_id)
        REFERENCES public.tps_qr (tps_id, id) ON DELETE SET NULL (qr_id),
    CONSTRAINT tps_checkins_election_voter_fkey FOREIGN KEY (election_id, voter_id)
        REFERENCES public.election_voters (election_id, voter_id) ON DELETE NO ACTION
        DEFERRABLE INITIALLY DEFERRED,
    CONSTRAINT chk_tps_checkins_source CHECK (source = ANY (ARRAY['VOTER_SCAN'::text, 'OPERATOR_SCAN'::text, 'OPERATOR_MANUAL'::text])),
    CONSTRAINT chk_tps_checkins_cancelled_by CHECK (
        (status = 'CANCELLED'::public.tps_checkin_status) = (cancelled_by IS NOT NULL)
        AND (cancelled_by IS NULL OR cancelled_by = ANY (ARRAY['VOTER'::text, 'OPERATOR'::text, 'ONLINE_CAST'::text, 'ADMIN'::text]))
    ),
    CONSTRAINT chk_tps_checkins_rejection_reason CHECK (rejection_reason IS NULL OR length(rejection_reason) BETWEEN 1 AND 140),
    CONSTRAINT chk_tps_checkins_used CHECK ((status = 'USED'::public.tps_checkin_status) = (used_at IS NOT NULL)),
    CONSTRAINT chk_tps_checkins_approved CHECK (
        status <> ALL (ARRAY['APPROVED'::public.tps_checkin_status, 'USED'::public.tps_checkin_status]) OR approved_at IS NOT NULL
    ),
    CONSTRAINT chk_tps_checkins_ended CHECK (
        (status = ANY (ARRAY['PENDING'::public.tps_checkin_status, 'APPROVED'::public.tps_checkin_status])) = (ended_at IS NULL)
    )
);
CREATE UNIQUE INDEX ux_tps_checkins_one_open ON public.tps_checkins USING btree (election_id, voter_id)
    WHERE (status = ANY (ARRAY['PENDING'::public.tps_checkin_status, 'APPROVED'::public.tps_checkin_status]));
CREATE INDEX idx_tps_checkins_election_voter_status ON public.tps_checkins USING btree (election_id, voter_id, status, scan_at DESC);
CREATE INDEX idx_tps_checkins_tps_status_scan ON public.tps_checkins USING btree (tps_id, status, scan_at);

-- voter_tps_qr (docs/tps-flow.md section 3): one row per enrolled (election, voter), created lazily
-- with INSERT ... ON CONFLICT DO NOTHING; the payload MAC key is secret (32 random bytes, encoded as
-- text because no bytea column is kept); rotation replaces secret in place. The baseline's qr_token
-- and is_active columns are dropped with its odd deferrable UNIQUE (voter_id, election_id, is_active).
CREATE TABLE public.voter_tps_qr (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    voter_id bigint NOT NULL REFERENCES public.voters (id) ON DELETE CASCADE,
    election_id bigint NOT NULL REFERENCES public.elections (id) ON DELETE CASCADE,
    secret text NOT NULL,
    rotated_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ux_voter_tps_qr_election_voter UNIQUE (election_id, voter_id),
    CONSTRAINT voter_tps_qr_election_voter_fkey FOREIGN KEY (election_id, voter_id)
        REFERENCES public.election_voters (election_id, voter_id) ON DELETE CASCADE,
    CONSTRAINT chk_voter_tps_qr_secret_length CHECK (length(secret) >= 43)
);

-- ---------------------------------------------------------------------------------------------
-- Ballots (C3, C4, C5, C16, C18)
-- ---------------------------------------------------------------------------------------------

-- votes: exactly seven columns. Nothing here is derived from or shared with the voter side.
-- cast_at has no default and is always a UTC+7 midnight; the check uses epoch arithmetic so it does
-- not depend on the session TimeZone.
CREATE TABLE public.votes (
    id uuid DEFAULT gen_random_uuid() NOT NULL PRIMARY KEY,
    election_id bigint NOT NULL REFERENCES public.elections (id) ON DELETE RESTRICT,
    candidate_id bigint NOT NULL,
    token_hash text NOT NULL,
    channel public.vote_channel NOT NULL,
    tps_id bigint,
    cast_at timestamp with time zone NOT NULL,
    CONSTRAINT votes_candidate_fkey FOREIGN KEY (election_id, candidate_id)
        REFERENCES public.candidates (election_id, id) ON DELETE RESTRICT,
    CONSTRAINT votes_tps_fkey FOREIGN KEY (election_id, tps_id)
        REFERENCES public.tps (election_id, id) ON DELETE RESTRICT,
    CONSTRAINT chk_votes_cast_at_jakarta_midnight CHECK (((extract(epoch FROM cast_at) + 25200) % 86400) = 0),
    CONSTRAINT chk_votes_channel_tps CHECK (
        (channel = 'TPS'::public.vote_channel AND tps_id IS NOT NULL)
        OR (channel = 'ONLINE'::public.vote_channel AND tps_id IS NULL)
    )
);
CREATE UNIQUE INDEX ux_votes_token_hash ON public.votes USING btree (token_hash);
CREATE INDEX idx_votes_election_candidate ON public.votes USING btree (election_id, candidate_id);
CREATE INDEX idx_votes_election_channel ON public.votes USING btree (election_id, channel);
CREATE INDEX idx_votes_election_tps ON public.votes USING btree (election_id, tps_id);

-- published_groups (C18): for each leaf cell of a sealed election (ONLINE, or one station), the
-- published group it belongs to. Written once by the seal transaction; never recomputed on a read.
-- leaf_key is 'ONLINE' or 'TPS:<station id>'. group_key is 'RESIDUAL' for the residual group, otherwise
-- the leaf's own key (a leaf that is not merged is its own group).
-- Storage convention for step 23: the seal writes one row for every leaf of the election (ONLINE when
-- online voting is enabled, and every station), including leaves with no votes, so a sealed election
-- always has rows and "rows missing" stays an error. When the election has fewer than five votes in
-- total, every leaf is written with group_key 'RESIDUAL'; the residual group then has fewer than five
-- votes and the publication function publishes no per-candidate number for it (rule 4).
CREATE TABLE public.published_groups (
    election_id bigint NOT NULL REFERENCES public.elections (id) ON DELETE CASCADE,
    channel public.vote_channel NOT NULL,
    tps_id bigint,
    leaf_key text GENERATED ALWAYS AS (
        CASE WHEN tps_id IS NULL THEN 'ONLINE' ELSE 'TPS:' || tps_id::text END
    ) STORED,
    group_key text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT published_groups_pkey PRIMARY KEY (election_id, leaf_key),
    CONSTRAINT published_groups_tps_fkey FOREIGN KEY (election_id, tps_id)
        REFERENCES public.tps (election_id, id) ON DELETE RESTRICT,
    CONSTRAINT chk_published_groups_leaf CHECK (
        (channel = 'ONLINE'::public.vote_channel AND tps_id IS NULL)
        OR (channel = 'TPS'::public.vote_channel AND tps_id IS NOT NULL)
    ),
    CONSTRAINT chk_published_groups_group_key CHECK (group_key = 'RESIDUAL' OR group_key = leaf_key)
);

-- ---------------------------------------------------------------------------------------------
-- Settings, branding, audit
-- ---------------------------------------------------------------------------------------------

CREATE TABLE public.app_settings (
    key character varying(100) NOT NULL PRIMARY KEY,
    value text NOT NULL,
    description text,
    updated_at timestamp without time zone DEFAULT now(),
    updated_by bigint REFERENCES public.user_accounts (id)
);
-- idx_app_settings_key of the baseline is dropped: it duplicated the primary key.

-- branding_files: C6 (data bytea dropped, storage_path required).
CREATE TABLE public.branding_files (
    id uuid NOT NULL PRIMARY KEY,
    election_id bigint NOT NULL REFERENCES public.elections (id) ON DELETE CASCADE,
    slot text NOT NULL,
    content_type text NOT NULL,
    size_bytes bigint NOT NULL,
    storage_path text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by_admin_id bigint REFERENCES public.user_accounts (id) ON DELETE SET NULL,
    CONSTRAINT branding_files_slot_check CHECK (slot = ANY (ARRAY['primary'::text, 'secondary'::text]))
);
CREATE INDEX idx_branding_files_election_slot ON public.branding_files USING btree (election_id, slot);

CREATE TABLE public.branding_settings (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    election_id bigint NOT NULL REFERENCES public.elections (id) ON DELETE CASCADE,
    primary_logo_id uuid REFERENCES public.branding_files (id) ON DELETE SET NULL,
    secondary_logo_id uuid REFERENCES public.branding_files (id) ON DELETE SET NULL,
    updated_by_admin_id bigint REFERENCES public.user_accounts (id) ON DELETE SET NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT branding_settings_election_id_key UNIQUE (election_id)
);

-- admin_audit_log (C8): operationally important events. A row about a voter never names a candidate.
CREATE TABLE public.admin_audit_log (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    actor_account_id bigint REFERENCES public.user_accounts (id) ON DELETE SET NULL,
    action text NOT NULL,
    entity_type text,
    entity_id text,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    request_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT chk_admin_audit_log_metadata_object CHECK (jsonb_typeof(metadata) = 'object'),
    CONSTRAINT chk_admin_audit_log_voter_rows_no_candidate CHECK (
        entity_type IS DISTINCT FROM 'voter'
        OR NOT (metadata ?| ARRAY['candidate_id', 'candidate_number', 'candidate_name', 'candidate'])
    )
);
CREATE INDEX idx_admin_audit_log_created_at ON public.admin_audit_log USING btree (created_at);
CREATE INDEX idx_admin_audit_log_entity ON public.admin_audit_log USING btree (entity_type, entity_id);
CREATE INDEX idx_admin_audit_log_actor ON public.admin_audit_log USING btree (actor_account_id) WHERE (actor_account_id IS NOT NULL);

-- ---------------------------------------------------------------------------------------------
-- Triggers (the baseline's set, plus the three sealing guards)
-- ---------------------------------------------------------------------------------------------

CREATE TRIGGER sync_lecturer_on_voter_update AFTER UPDATE OF faculty_code, study_program_code, class_label ON public.voters
    FOR EACH ROW WHEN ((new.voter_type = 'LECTURER'::text)) EXECUTE FUNCTION public.sync_lecturer_from_voter();
CREATE TRIGGER sync_staff_on_voter_update AFTER UPDATE OF faculty_code, faculty_name, class_label ON public.voters
    FOR EACH ROW WHEN ((new.voter_type = 'STAFF'::text)) EXECUTE FUNCTION public.sync_staff_from_voter();
CREATE TRIGGER sync_student_on_voter_update AFTER UPDATE OF faculty_code, study_program_code, cohort_year, class_label ON public.voters
    FOR EACH ROW WHEN ((new.voter_type = 'STUDENT'::text)) EXECUTE FUNCTION public.sync_student_from_voter();

CREATE TRIGGER update_candidates_updated_at BEFORE UPDATE ON public.candidates FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
CREATE TRIGGER update_election_voters_updated_at BEFORE UPDATE ON public.election_voters FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
CREATE TRIGGER update_elections_updated_at BEFORE UPDATE ON public.elections FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
CREATE TRIGGER update_students_updated_at BEFORE UPDATE ON public.students FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
CREATE TRIGGER update_tps_updated_at BEFORE UPDATE ON public.tps FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
CREATE TRIGGER update_user_accounts_updated_at BEFORE UPDATE ON public.user_accounts FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
CREATE TRIGGER update_voter_status_updated_at BEFORE UPDATE ON public.voter_status FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
CREATE TRIGGER update_voters_updated_at BEFORE UPDATE ON public.voters FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER votes_refuse_after_seal BEFORE INSERT OR UPDATE OR DELETE ON public.votes
    FOR EACH ROW EXECUTE FUNCTION public.votes_refuse_after_seal();
CREATE TRIGGER published_groups_refuse_after_seal BEFORE INSERT OR UPDATE OR DELETE ON public.published_groups
    FOR EACH ROW EXECUTE FUNCTION public.published_groups_refuse_after_seal();
CREATE TRIGGER elections_sealed_immutable BEFORE UPDATE ON public.elections
    FOR EACH ROW EXECUTE FUNCTION public.elections_sealed_immutable();

-- ---------------------------------------------------------------------------------------------
-- C9: row-level security on every table, no policies; no privileges for the API roles.
-- ---------------------------------------------------------------------------------------------

-- Every table in public, including the runner's bookkeeping table (created before this file).
DO $$
DECLARE
    t record;
BEGIN
    FOR t IN
        SELECT c.relname
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
    LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.relname);
    END LOOP;
END
$$;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated, service_role;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated, service_role;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM anon, authenticated, service_role;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM anon, authenticated, service_role;

-- Objects created later by postgres get nothing either.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated, service_role;
-- EXECUTE for PUBLIC is a global default; it can only be revoked without IN SCHEMA.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- Fail the migration if any API role still holds anything in public (table, sequence, function, or
-- CREATE on the schema), whatever granted it. On Supabase this also catches default privileges of
-- another role (for example supabase_admin) that this file does not know about.
DO $$
DECLARE
    r text;
    leftover text;
BEGIN
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r) THEN
            CONTINUE;
        END IF;
        SELECT string_agg(o, ', ') INTO leftover FROM (
            SELECT format('table %I', c.relname) AS o
            FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
              AND (has_table_privilege(r, c.oid, 'SELECT') OR has_table_privilege(r, c.oid, 'INSERT')
                OR has_table_privilege(r, c.oid, 'UPDATE') OR has_table_privilege(r, c.oid, 'DELETE')
                OR has_table_privilege(r, c.oid, 'TRUNCATE') OR has_table_privilege(r, c.oid, 'REFERENCES')
                OR has_table_privilege(r, c.oid, 'TRIGGER'))
            UNION ALL
            SELECT format('sequence %I', c.relname)
            FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind = 'S'
              AND (has_sequence_privilege(r, c.oid, 'USAGE') OR has_sequence_privilege(r, c.oid, 'SELECT')
                OR has_sequence_privilege(r, c.oid, 'UPDATE'))
            UNION ALL
            SELECT format('function %s', p.oid::regprocedure)
            FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public' AND has_function_privilege(r, p.oid, 'EXECUTE')
            UNION ALL
            SELECT 'CREATE on schema public' WHERE has_schema_privilege(r, 'public', 'CREATE')
        ) x;
        IF leftover IS NOT NULL THEN
            RAISE EXCEPTION 'role % still holds privileges in public: %', r, leftover;
        END IF;
    END LOOP;
END
$$;
