-- db/local/roles.sql: local-only role bootstrap (PGlite and Docker Postgres; never Supabase).
--
-- Reproduces what a new Supabase project starts with in schema public, so that the revokes in
-- db/migrations/0001_init.sql (C9) are tested against the same starting point and not against bare
-- roles that never had anything:
--   * the API roles anon, authenticated and service_role (service_role bypasses row-level security);
--   * USAGE on schema public for them and, explicitly, for postgres (no CREATE for the API roles);
--   * ALL on every existing table, sequence and function in public;
--   * default privileges for objects that postgres creates in public later: ALL on tables,
--     sequences and functions to the three roles and, explicitly, to postgres itself.
-- The explicit grants to postgres change nothing it can do, but 0001 leaves them in place, so the catalog
-- comparison (pnpm db:drift:remote) sees them.
-- Supabase sets the same defaults for supabase_admin as well; that role does not exist locally and
-- creates nothing in this project, so it is not reproduced. Step 12 compares these grants with the
-- real project's and corrects this file if they differ.
--
-- Plain SQL, idempotent, run by the runner as postgres before any migration.

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        CREATE ROLE anon NOLOGIN NOINHERIT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        CREATE ROLE authenticated NOLOGIN NOINHERIT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
        CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;
    END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO postgres, anon, authenticated, service_role;

GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON ALL FUNCTIONS IN SCHEMA public TO anon, authenticated, service_role;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES TO postgres, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO postgres, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON FUNCTIONS TO postgres, anon, authenticated, service_role;
