-- =====================================================================
-- PROVISIONAL drift patch: migration replay  ->  best-known production.
-- Applied by build-baseline.sh AFTER pemira-api/migrations/*.up.sql have
-- been replayed (numerically, errors tolerated) into a throwaway database.
--
-- Every statement cites the evidence it is based on. Everything here is to
-- be re-derived from the real production dump once prerequisite P1 is met
-- (see docs/parity/schema-resolution.md). Nothing in this file is ever run
-- against production.
--
-- Evidence keys (paths relative to pemira-project/pemira-api/):
--   [L]   PRODUCTION_SCHEMA_20251127_092346.txt   (column listing, myschema, 2025-11-27 02:20 UTC)
--   [V]   SCHEMA_VERIFICATION_20251127_133551.txt (31 tables "moved from myschema to public", 06:34 UTC)
--   [D]   DB_COMPARISON_FINAL_20251219.md          (vote_stats created in myschema; column added to public.voter_status)
--   [M##] migrations/0##_*.up.sql
-- =====================================================================

\set ON_ERROR_STOP on
SET search_path = public;

-- ---------------------------------------------------------------------
-- 1. Columns whose production type/nullability differs from the migrations [L]
-- ---------------------------------------------------------------------

-- [L] app_settings.updated_at is "timestamp without time zone", updated_by is
-- "integer" ([M32] says TIMESTAMPTZ / BIGINT; fix_db_issues.sql would change
-- them back, but [L] (one day later) shows it had not been applied).
ALTER TABLE app_settings
    ALTER COLUMN updated_at TYPE timestamp without time zone USING updated_at AT TIME ZONE 'UTC',
    ALTER COLUMN updated_by TYPE integer;

-- [L] branding_files / candidate_media carry a NOT NULL "data bytea" column and a
-- nullable storage_path ([M15]/[M16] define storage_path NOT NULL and no data).
-- Context in the plan: the Go API reads/writes these bytea columns today.
ALTER TABLE branding_files ADD COLUMN data bytea;
UPDATE branding_files SET data = ''::bytea WHERE data IS NULL;
ALTER TABLE branding_files ALTER COLUMN data SET NOT NULL,
                           ALTER COLUMN storage_path DROP NOT NULL;

ALTER TABLE candidate_media ADD COLUMN data bytea;
UPDATE candidate_media SET data = ''::bytea WHERE data IS NULL;
ALTER TABLE candidate_media ALTER COLUMN data SET NOT NULL,
                            ALTER COLUMN storage_path DROP NOT NULL;

-- [L] voters.voting_method_preference is character varying DEFAULT 'ONLINE'::character varying
-- ([M23] defines it as voting_method enum). The Go code does not reference it.
ALTER TABLE voters ALTER COLUMN voting_method_preference DROP DEFAULT;
ALTER TABLE voters ALTER COLUMN voting_method_preference TYPE character varying USING voting_method_preference::text;
ALTER TABLE voters ALTER COLUMN voting_method_preference SET DEFAULT 'ONLINE'::character varying;

-- ---------------------------------------------------------------------
-- 2. Tables present in production but defined by no migration [L][V]
--    Columns from [L]; primary keys are an ASSUMPTION (not in [L]).
-- ---------------------------------------------------------------------
CREATE TABLE migration_history (
    id          serial PRIMARY KEY,
    version     integer NOT NULL,
    name        text NOT NULL,
    applied_at  timestamptz NOT NULL DEFAULT now(),
    success     boolean NOT NULL DEFAULT true
);

CREATE TABLE schema_migrations (
    version bigint NOT NULL PRIMARY KEY,
    dirty   boolean NOT NULL
);

-- ---------------------------------------------------------------------
-- 3. Schema placement (ASSUMPTION A1/A2, documented in schema-resolution.md)
--    A1: the 31 application tables live in public [V][D][M38]; myschema holds
--        no stale copies (to be confirmed by P1).
--    A2: the tables were moved with ALTER TABLE ... SET SCHEMA, which does not
--        move types or functions, so the 10 enum types and the trigger
--        functions stayed in myschema. Supporting evidence: [M34] alters
--        myschema.candidate_status by qualified name after the move.
--    A3: vote_stats was created in myschema [D].
-- ---------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS myschema;

ALTER TYPE public.academic_status        SET SCHEMA myschema;
ALTER TYPE public.ballot_scan_status     SET SCHEMA myschema;
ALTER TYPE public.candidate_status       SET SCHEMA myschema;
ALTER TYPE public.election_status        SET SCHEMA myschema;
ALTER TYPE public.election_voter_status  SET SCHEMA myschema;
ALTER TYPE public.tps_checkin_status     SET SCHEMA myschema;
ALTER TYPE public.tps_status             SET SCHEMA myschema;
ALTER TYPE public.user_role              SET SCHEMA myschema;
ALTER TYPE public.vote_channel           SET SCHEMA myschema;
ALTER TYPE public.voting_method          SET SCHEMA myschema;

ALTER FUNCTION public.update_updated_at_column() SET SCHEMA myschema;
ALTER FUNCTION public.sync_student_from_voter()  SET SCHEMA myschema;
ALTER FUNCTION public.sync_lecturer_from_voter() SET SCHEMA myschema;
ALTER FUNCTION public.sync_staff_from_voter()    SET SCHEMA myschema;

ALTER TABLE public.vote_stats SET SCHEMA myschema;

-- ---------------------------------------------------------------------
-- 4. Migration 034 replayed verbatim now that myschema.candidate_status exists.
--    ASSUMPTION: 034 was applied in production (the Go code uses PUBLISHED/HIDDEN).
--    Its unqualified ALTER TABLE candidates resolves through search_path.
-- ---------------------------------------------------------------------
SET search_path = myschema, public;
ALTER TYPE myschema.candidate_status ADD VALUE IF NOT EXISTS 'PUBLISHED';
ALTER TYPE myschema.candidate_status ADD VALUE IF NOT EXISTS 'DRAFT';
ALTER TYPE myschema.candidate_status ADD VALUE IF NOT EXISTS 'HIDDEN';
ALTER TYPE myschema.candidate_status ADD VALUE IF NOT EXISTS 'ARCHIVED';
