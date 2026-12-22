# Baseline schema vs `pemira-api/migrations/`

Status: **PROVISIONAL.** `db/baseline/schema.sql` is not built from a production dump, because that dump (prerequisite P1) does not exist yet. It is built from the migrations plus the production evidence in the repository. Once P1 delivers `dump_schema_myschema.sql` and `dump_schema_public.sql`, `schema.sql` is regenerated from those dumps (owners and grants stripped) and this document is rewritten as a diff between the real dump and the migrations. Every row marked BLOCKED(P1) below is confirmed or corrected at that point.

Paths are relative to `pemira-project/`. Evidence keys:

| Key | Source |
|---|---|
| [L] | `pemira-api/PRODUCTION_SCHEMA_20251127_092346.txt`: column listing of the 31 tables in `myschema`, 2025-11-27 02:20 UTC. Columns, types, nullability and defaults only (defaults cut at 40 characters, names at 25). No indexes, constraints, triggers, types or grants. |
| [C] | `pemira-api/SCHEMA_COMPARISON_REPORT.txt`, 2025-11-27 02:23 UTC: `last_login_at` and `login_count` added to `myschema.user_accounts` by hand. |
| [V] | `pemira-api/SCHEMA_VERIFICATION_20251127_133551.txt`, 06:34 UTC the same day: "31 tables in public", "all tables have been successfully moved from myschema to public". |
| [D] | `pemira-api/DB_COMPARISON_FINAL_20251219.md`: `myschema.vote_stats` created by hand; `digital_signature` added to `public.voter_status` by hand, which fixed `GET /admin/elections/{id}/voters/{voterID}`. |
| [F] | `pemira-api/fix_db_issues.sql` (dated 2025-11-26). [L], taken a day later, does not show its changes, so it is treated as not applied. |
| [M##] | `pemira-api/migrations/0##_*.up.sql` |

## How the baseline is produced

`db/baseline/build/build-baseline.sh` does four things against a throwaway local PostgreSQL 16:

1. Replays every `*.up.sql` in numeric order into an empty database, with errors allowed. The migrations cannot be replayed cleanly, and the errors are logged to `db/baseline/build/replay-errors.log`:

   | Migration | Errors | Cause |
   |---|---|---|
   | 002 | 21 | creates `tps`, `voter_status`, `votes` and others with foreign keys to `elections`, `voters`, `candidates`, `user_accounts`, which 003/004 create later |
   | 003 | 5 | `vote_tokens` references `tps`, which 002 failed to create |
   | 006 | 10 | alters `tps`/`tps_qr`, which do not exist yet |
   | 034 | 6 | qualifies `myschema.candidate_status`, but every other migration writes to `public` |

   `010_full_schema_fix` recreates everything that 002, 003 and 006 lost (`CREATE TABLE IF NOT EXISTS ...`). After the replay, the column set matches [L] except for the drift listed below. The README's suggested order (003, 004, 002) fails too: 003 already needs `tps`.
2. Applies `build/10_drift_to_production.sql`, which aligns the replay with [L] and places objects in schemas (assumptions A1 to A3).
3. Applies `build/20_after_034.sql` (the second half of migration 034, which needs its own transaction).
4. Dumps both schemas with `pg_dump --schema-only --no-owner --no-privileges` (version 16, fixed `--restrict-key` so the output is deterministic) into `db/baseline/schema.sql`. Running the script twice gives byte-identical output. The dump contains `\restrict` / `\unrestrict` lines (added by the pg_dump security releases of August 2025), so it must be loaded with psql 16.10+, 17.6+ or 18+; older psql clients reject those lines.

Verification: the columns of the loaded baseline were compared mechanically with [L] (normalised `table|column|type|nullability`). The only differences are the post-listing columns and tables in section 2.

## 1. Where production (per [L]) differs from the migrations, and the baseline follows production

| Object | Migrations say | Production evidence | Baseline | Status |
|---|---|---|---|---|
| `app_settings.updated_at` | `timestamptz` [M32] | `timestamp without time zone` [L] | follows [L] | BLOCKED(P1) |
| `app_settings.updated_by` | `bigint` FK to `user_accounts` [M32] | `integer` [L]; [F] would change it to bigint but was evidently not applied | `integer`, FK kept (from [M32]; not visible in [L]) | BLOCKED(P1) |
| `branding_files.data` | does not exist [M15] | `bytea NOT NULL` [L]; the Go API reads and writes it | added `bytea NOT NULL` | BLOCKED(P1) |
| `branding_files.storage_path` | `NOT NULL` [M15] | nullable [L] | nullable | BLOCKED(P1) |
| `candidate_media.data` | does not exist [M16] | `bytea NOT NULL` [L] | added `bytea NOT NULL` | BLOCKED(P1) |
| `candidate_media.storage_path` | `NOT NULL` [M16] | nullable [L] | nullable | BLOCKED(P1) |
| `voters.voting_method_preference` | `voting_method` enum, default `'ONLINE'` [M23] | `character varying`, default `'ONLINE'::character varying` [L]; [F] would drop it | varchar as in [L]; no Go code reads it | BLOCKED(P1) |
| `migration_history` | no migration | 5 columns [L] | created; primary key on `id` assumed | BLOCKED(P1) |
| `schema_migrations` | no migration | 2 columns [L] | created; primary key on `version` assumed | BLOCKED(P1) |
| Column order of `branding_files` and `candidate_media` | `storage_path` 6th | `data` 6th, `storage_path` last [L] | `storage_path` 6th, `data` last | cosmetic; only matters for `SELECT *` |
| Indexes, unique constraints, check constraints, foreign keys, triggers | as in the migrations | not in [L] | as produced by the replay (74 indexes, 63 foreign keys, 11 triggers) | BLOCKED(P1): no repo document lists them |

## 2. Changes after [L] (migrations 033 to 039), and how the baseline treats them

[L] predates migrations 033 to 039. Which of them reached production is known only in part.

| Migration | Change | Evidence for production | Baseline |
|---|---|---|---|
| 033 | `voters.semester integer` + partial index | none; the Go SQL uses `semester` heavily | present (assumed applied) — BLOCKED(P1) |
| 034 | adds `PUBLISHED`, `DRAFT`, `HIDDEN`, `ARCHIVED` to **`myschema.candidate_status`**; `candidates.status` default `'DRAFT'` | it is the only migration that names `myschema`, written after the move to `public` [V]: that suggests the type stayed in `myschema` (assumption A2). The Go code uses `PUBLISHED` and `HIDDEN` | 034 replayed verbatim against `myschema.candidate_status`; default `'DRAFT'` — BLOCKED(P1) |
| 035 | `candidates.deleted_at`, `deleted_by_admin_id`, index | none; the Go SQL uses both columns | present — BLOCKED(P1) |
| 036 | `voter_status.digital_signature text` | not applied until 2025-12-19, then added by hand to **`public.voter_status`** [D] | renamed by 038 |
| 037 | `vote_stats` (no schema named) | created by hand as **`myschema.vote_stats`** [D] | `myschema.vote_stats` (assumption A3) |
| 038 | renames `public.voter_status.digital_signature` to `digital_signature_url` (schema-qualified `public`) | none beyond the file itself | applied: `public.voter_status.digital_signature_url` |
| 039 | `ADD COLUMN IF NOT EXISTS digital_signature_url` (unqualified) | none | no-op after 038 |

## 3. Schema placement (not expressible in the migrations at all)

Every migration except 034 and 038 is unqualified, so it lands in whatever schema comes first in the search_path of whoever runs it. The baseline places objects as follows. These are assumptions, documented and argued in `schema-resolution.md` section 1:

- A1: all application tables except `vote_stats` are in `public`, with no stale copies in `myschema` ([V], [D], [M38]).
- A2: the 10 enum types and the 4 trigger functions (`update_updated_at_column`, `sync_student_from_voter`, `sync_lecturer_from_voter`, `sync_staff_from_voter`) are in `myschema`. Reason: [V] reports that tables were moved out of `myschema`; `ALTER TABLE ... SET SCHEMA` moves a table with its indexes, constraints and owned sequences but not the types its columns use or the functions its triggers call, and [M34] later addresses `myschema.candidate_status` by name.
- A3: `vote_stats` is in `myschema` [D].

Consequence: with `search_path = myschema, public` every name resolves (tables in `public` and `vote_stats` in `myschema`); with the PostgreSQL default `"$user", public`, `vote_stats`, every enum type and every trigger function fail to resolve. The diagnostic's local run against the baseline shows exactly this (`06_resolve_*.csv`).

## 4. What the code uses that neither the migrations nor production have

| Name | Used at | In migrations | In [L] | Baseline | Effect in Go |
|---|---|---|---|---|---|
| `votes.created_at` | `pemira-api/internal/tps/admin_repository_pgx.go:580` (`ListMonitorForElection`) | no | no | absent | the query would fail with 42703. Its route `GET /admin/elections/{id}/tps/monitor` (`cmd/api/main.go:351`) is shadowed by the `/{electionID}/tps` sub-router mounted earlier (`main.go:298`) and answers 404 locally, so the failing query is unreachable through HTTP. Step 1/3 should record this. |
| `audit_logs` | `internal/tps/service_checkin.go:588` (live), `internal/voting/service_tps.go:356` and `transaction.go:145` (dead code) | no | no | absent | inserts fail where reached |
| `tps_panitia` | `internal/tps/repository_postgres.go:389-444`, `service_checkin.go:519` | no (only mentioned in `migrations/README.md`) | no | absent | those queries fail where reached |
| `voter_election_status` | `internal/voting/transaction.go:45` (dead code) | no | no | absent | none (not wired) |

Creating `audit_logs` is out of scope (plan, "Database and schema handling").

## 5. Vote-side columns with time defaults (baseline; production BLOCKED(P1))

| Table | Column | Default | Covered by the secrecy sub-plan |
|---|---|---|---|
| `votes` | `cast_at` | `now()` | yes: written day-truncated (L3), constant after sealing |
| `votes` | `created_at` | does not exist | the known suspect; P1 confirms whether it exists live |
| `tps_ballot_scans` | `scanned_at` | `now()` | yes: kept on the voter-side scan row on purpose; `candidate_id`, `candidate_qr_id`, `raw_payload` are nulled or redacted (L2), and `votes.ballot_scan_id`/`candidate_qr_id` are NULL |
| `vote_stats` | `updated_at` | `now()` | yes: not written during voting, rebuilt at sealing (L5) |

No vote-side time column beyond those the sub-plan already names exists in the baseline. If the P1 dump shows another one (for example `votes.created_at`), it must be added to the sub-plan before step 24.

## 6. Contents that are not production data

- `db/baseline/schema.sql`: schema only, no owners, no grants, no rows.
- `db/baseline/seed.sql`: synthetic rows only (fake names, NIMs `2000000001`, `2000000002`, NIDN `9000000001`, `example.test` addresses). All seeded accounts share the local-only fixture password `local-dev-only`.
- `db/baseline/roles.sql`: creates the Supabase API role names (`anon`, `authenticated`, `service_role`) as NOLOGIN roles so that grant checks run locally. No grants are reproduced (unknown until P1).
- Nothing was read from `pemira-api/.env` or `pemira-api/backup/`.
