# Schema resolution map (plan step 2)

Status: **BLOCKED(P1).** The tooling is written and tested against local databases. Every result about production waits for prerequisite P1: someone with production database access runs the diagnostic in `db/diagnostics/` and returns its output directory. Nothing in this document comes from a connection to production.

Goal (plan, "Schema resolution"): for every name the application's SQL uses (tables, enum types, trigger functions), find the physical object in `myschema` or `public` that the running Go API uses, and find one `search_path` order that reproduces the whole map. Next.js then runs every transaction with `SET LOCAL search_path = <that order>`, and a test asserts the map.

Paths are relative to `pemira-project/` unless they start with `db/` or `docs/` (those are in `pemira-next/`).

> Historical: production was wiped, so the diagnostic will not run; plan step 16 deleted `db/diagnostics/`.

## 1. Evidence we already have (repository documents only)

| When (UTC) | Evidence | What it shows |
|---|---|---|
| always | `pemira-api/pkg/database/postgres.go:22-23` | the Go pool sends `search_path=myschema,public` as a startup parameter, with the simple query protocol for the Supabase transaction pooler (`:25-27`) |
| 2025-11-27 02:20 | `pemira-api/PRODUCTION_SCHEMA_20251127_092346.txt` | 31 tables, all in `myschema`; no `vote_stats`, no `audit_logs`, no `tps_panitia`, no `votes.created_at` |
| 2025-11-27 02:23 | `pemira-api/SCHEMA_COMPARISON_REPORT.txt` | the admin login fix was applied as `ALTER TABLE myschema.user_accounts ...`, and login then worked: at that moment the API resolved `user_accounts` to `myschema` |
| 2025-11-27 06:34 | `pemira-api/SCHEMA_VERIFICATION_20251127_133551.txt` | "31 tables in public"; "all tables have been successfully moved from myschema to public" |
| after 2025-11-27 | `pemira-api/migrations/034_add_candidate_statuses.up.sql` | alters `myschema.candidate_status` by name: the enum type is (or was) in `myschema` |
| after 2025-11-27 | `pemira-api/migrations/038_rename_digital_signature_to_url.up.sql:9-21` | renames the column on `public.voter_status` by name |
| 2025-12-19 | `pemira-api/DB_COMPARISON_FINAL_20251219.md` | `vote_stats` created as `myschema.vote_stats`; adding a column to `public.voter_status` fixed the live endpoint `GET /admin/elections/{id}/voters/{voterID}` |

What follows from these, and what does not:

- On 2025-12-19 the API resolved `voter_status` to `public`. Either `myschema` held no `voter_status` any more (consistent with the 06:34 move), or the API's `search_path` did not reach the server at all.
- If the `search_path` did not reach the server (default `"$user", public`), `vote_stats` in `myschema` would not resolve and every vote would fail when it updates the counter (`internal/voting/repository_stats.go:18`). The December report claims vote counting was fixed but shows no vote cast after the fix. So the evidence fits hypothesis **H1** (the pooler honours `search_path`; `myschema` holds only `vote_stats` plus the types and functions that the move left behind) better than **H2** (the pooler drops it), but it does not decide between them. BLOCKED(P1): the pooler probe (section 3.5) decides it.
- Whether stale copies of any table are still in `myschema` is unknown. BLOCKED(P1).
- The simplest reading of the December report: migration 036 had never been applied to production, so `digital_signature` was missing from the only copy of `voter_status`, which was in `public`; adding it there fixed the endpoint. That fits A1 and H1 and needs no stale `myschema` copy. (The self-test, section 5, also shows the other possibility: a stale `myschema.voter_status` without the column produces the same error. Under H1 a fix in `public` would not have cured that, which is why the simpler reading is preferred; P1 confirms it.)

### Assumptions used for the provisional local baseline (to be replaced by the P1 result)

- **A1**: all application tables except `vote_stats` live in `public`; `myschema` holds no stale table copies.
- **A2**: the 10 enum types and the 4 trigger functions live in `myschema` (an `ALTER TABLE ... SET SCHEMA` move leaves types and functions behind; migration 034 names `myschema.candidate_status`).
- **A3**: `vote_stats` lives in `myschema`.

Under A1 to A3, `search_path = myschema, public` reproduces the map and so does `public, myschema`; the PostgreSQL default does not. See `docs/parity/schema-baseline-diff.md`.

## 2. What the diagnostic produces

`db/diagnostics/run-diagnostic.sh full OUTDIR` writes:

| File | Content |
|---|---|
| `dump_schema_myschema.sql`, `dump_schema_public.sql` | `pg_dump --schema-only --schema=<s>` with owners and grants: types, functions, triggers, sequences, defaults, indexes, constraints, grants, RLS policies. Publication membership is **not** in these files: it is in `dump_global_objects.sql` and `18b_publication_tables.csv` |
| `dump_global_objects.sql` | `pg_dump --schema-only --exclude-schema='*'`: publications with their tables, and other database-wide objects |
| `report.txt` | every query result below in readable form |
| `00_server.csv` | server version, connected role, whether the transaction is read only, and the session's `search_path` captured before the script overrides it |
| `01_role_db_settings.csv` | role-level and database-level settings from `pg_db_role_setting`, with `is_api_role`. Only allow-listed keys show a value (`search_path`, `pgrst.db_schemas`, timeouts, logging and a few others); every other value is printed as `<redacted>`, because Supabase databases can carry secrets in database settings |
| `01b_api_role.csv` | attributes and memberships of the API's login role (`API_ROLE`) |
| `02_settings.csv` | `log_statement`, `log_min_duration_statement`, `pgaudit.*`, `wal_level`, `shared_preload_libraries` and related settings, with `reset_val` and `boot_val`; `search_path` shows the session value from before the override; of `pgrst.*` only the allow-listed names of `01` |
| `03_schemas.csv` | owner and ACL of both schemas |
| `04_relations.csv` | every table, view, sequence in both schemas with RLS flags and estimated rows |
| `05_presence.csv` | for every application name: present in `myschema`, in `public`, in another schema |
| `06_resolve_<order>.csv` | what each name resolves to, computed by the server (`to_regclass`, `to_regtype`, function lookup along `current_schemas`) under `myschema,public`, `public,myschema` and the default `"$user",public` |
| `07_tables_in_both.csv` | table names present in both schemas |
| `08_columns.csv` | all columns of both schemas: type (schema-qualified), type schema, NOT NULL, default expression as stored |
| `09_row_facts.csv` | per table and schema: row count, newest `created_at`, newest `updated_at`, `max(id)` (aggregates only), and `rls_filtered` (`row_security_active`): when true, RLS policies filter what the diagnostic role sees and the numbers are not evidence |
| `10_stats_diagnostic.csv` | `pg_stat_user_tables` counters (inserts, updates, deletes, seq and index scans) |
| `11_sequences.csv` | `last_value` of every sequence and the column that owns it |
| `12_vote_side_time_columns.csv` | every time column and default on `votes`, `tps_ballot_scans`, `vote_stats` (and the voter-side vote tables), with a flag for `now()`-like defaults |
| `12b_votes_created_at.csv` | whether `votes.created_at` exists, per schema |
| `12c_vote_side_triggers.csv` | triggers on the vote-side tables |
| `13_voter_status_signature.csv` | which copy of `voter_status` has `digital_signature_url` (and the old `digital_signature`) |
| `14_enum_types.csv`, `14b_enum_usage.csv` | enum types per schema with labels and a both-schemas flag; for every enum column, which schema's type it actually uses |
| `15_functions.csv`, `15b_triggers.csv` | functions per schema (with `proconfig`, i.e. a per-function `search_path`) and a both-schemas flag; every trigger and the exact function it calls |
| `16_cross_schema_deps.csv` | foreign keys and views that point from one schema into the other (a stale copy that is still referenced) |
| `17_api_role_privileges.csv`, `17b_schema_usage.csv`, `17c_policies.csv`, `17d_default_privileges.csv` | Data API exposure: privileges of `anon`, `authenticated`, `service_role`, `authenticator` and PUBLIC; schema USAGE; RLS policies; default privileges. The exposed-schema list of the Data API (`pgrst.db_schemas`) appears in `01_role_db_settings.csv` when it is set as a role setting; the Supabase dashboard setting "Exposed schemas" is the authoritative source and must be copied by hand if it is not visible there |
| `18_*.csv` | publications, their tables and schemas, replication slots |
| `19_extensions.csv` | extensions and their schemas |

Application names checked (derived by `db/diagnostics/derive-names.sh`, which scans the SQL strings of the non-test Go code, `queries/*.sql` and the migrations, and fails if a migration table, enum or trigger function is missing from the lists):

- Tables: the 31 in the 2025-11-27 listing, `vote_stats`, and three names the code references but nothing defines: `audit_logs`, `tps_panitia` (live code), `voter_election_status` (dead code).
- Enum types: `academic_status`, `ballot_scan_status`, `candidate_status`, `election_status`, `election_voter_status`, `tps_checkin_status`, `tps_status`, `user_role`, `vote_channel`, `voting_method`. The Go SQL contains no explicit cast to any of them (only `::text`, `::int`, `::bigint`, `::date`, `::numeric`, ...); it relies on column types and on stored defaults, which reference the type by OID. They are still mapped, because Next.js may add casts and because a second type of the same name changes what an unqualified cast means.
- Functions: the trigger functions `update_updated_at_column`, `sync_student_from_voter`, `sync_lecturer_from_voter`, `sync_staff_from_voter`. Their bodies use unqualified table names (`UPDATE students ...`), which resolve through the search_path of the session that fires the trigger, unless `proconfig` pins one.

## 3. How to run (for the user or database administrator)

### 3.1 Requirements

- `psql` and `pg_dump` of a major version at least that of the server (16 or newer advised), `python3`, and Go 1.24+ for the pooler probe, which is **required**: without its output the derivation proposes nothing recordable (3.5, 3.6).
- A connection that is **direct or through the session pooler (port 5432)**. The script refuses port 6543 (transaction pooler) because `pg_dump` needs a stable session.
- A role that can read the catalogs and `SELECT` the tables of both schemas. Meaningful row counts and maxima need a role with `BYPASSRLS` or ownership of the tables; otherwise any table with RLS enabled reports `rls_filtered = true` and its numbers are not evidence. A dedicated read-only role is best; creating one is a change to production and is the administrator's decision, not part of this diagnostic. The script never needs a superuser.
- The password in `~/.pgpass` or `PGPASSWORD`. The script refuses a URL that contains a password.
- A quiet moment (no election running), so that other traffic does not blur the before/after counters.

### 3.2 Safety properties

- `diagnostic.sql` and `snapshot.sql` run in one `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY` transaction that ends with `ROLLBACK`, and stop before any query if the transaction is not read only. `PGOPTIONS=-c default_transaction_read_only=on` is also set for the session (`DIAG_NO_PGOPTIONS=1` disables it if a pooler rejects startup options). `pg_dump` runs in its own read-only snapshot.
- Statements are wrapped in savepoints (`ON_ERROR_ROLLBACK`), so a missing privilege skips one query and is listed in `errors.txt`.
- `statement_timeout` 60 s and `lock_timeout` 5 s are set with `SET LOCAL`. `pg_dump` runs with `--lock-wait-timeout=5s` and takes `ACCESS SHARE` locks, which only conflict with DDL. The run exits non-zero if any `dump_*.err` is non-empty.
- No row is selected; only counts, maxima and catalog data. Settings outside the allow-list are redacted.
- Locally verified (section 5): the full run changes no write counter, and a write under the same session settings is rejected with `cannot execute INSERT in a read-only transaction`.

### 3.3 Full run

```sh
cd pemira-next
export DIAG_DATABASE_URL='postgresql://<read-only role>@<host>:5432/postgres?sslmode=require'
export PGPASSWORD='...'            # or ~/.pgpass
export API_ROLE='<login role name in the Go API DATABASE_URL>'   # name only
OUT=$HOME/pemira-diag-$(date +%Y%m%d)
db/diagnostics/run-diagnostic.sh full "$OUT"
```

### 3.4 Before/after around one known write through the Go API

The known write is **one admin login through the production Go API**. Every login inserts one `user_sessions` row and updates `user_accounts.last_login_at` and `login_count` (`internal/auth/service_auth.go:446-452`). No election data is touched. Do not cast a vote on production for this.

```sh
db/diagnostics/run-diagnostic.sh snapshot "$OUT" before
# log in once at the production admin login page (or POST /api/v1/auth/login)
# optional reads that touch more tables: GET /api/v1/elections/current,
#   GET /api/v1/elections/<id>/candidates, GET /api/v1/master/faculties
sleep 30     # table statistics are flushed by the API's backend with a delay
db/diagnostics/run-diagnostic.sh snapshot "$OUT" after
db/diagnostics/run-diagnostic.sh compare  "$OUT" before after
```

Expected: `user_sessions` shows `d_n_tup_ins >= 1` and `user_accounts` shows `d_n_tup_upd >= 1` in exactly one schema. That schema is the live copy of those two tables. Read deltas (`d_seq_scan`, `d_idx_scan`) point at the live copy of tables the optional reads touch. With transaction pooling, counters belong to the server backend that ran the query and are flushed when it goes idle; if nothing shows, wait longer and take another `after` snapshot.

### 3.5 Pooler probe (REQUIRED: does the pooler apply the Go API's search_path?)

`db/diagnostics/pooler-probe/` connects exactly as the Go API does (pgxpool, `RuntimeParams["search_path"] = "myschema,public"`, simple protocol), opens 20 read-only transactions on pooled connections, and records the `search_path` the server reports and what every application name resolves to. Run it with the API's own host, port (6543) and role:

```sh
cd db/diagnostics/pooler-probe
PROBE_DATABASE_URL='postgresql://<api role>@<pooler host>:6543/postgres?sslmode=require' \
PGPASSWORD='...' go run . > "$OUT/probe_pooler6543.csv" \
  || { echo "probe failed"; rm -f "$OUT/probe_pooler6543.csv"; }
```

The probe is required. Check its exit status as above: on any error it exits non-zero (after flushing the rows already written), and a partial or empty file must not be kept; an empty `probe_*.csv` makes the derivation report `PROBE FAILED`. If every row reports `myschema, public` (or `myschema,public`), the pooler applies the startup parameter (H1). Any other value, or values that differ between iterations, means it does not, or not consistently (H2): then the API's real resolution is what that value produces, and section 4 must use it.

### 3.6 Derivation

```sh
db/diagnostics/run-diagnostic.sh derive "$OUT"     # writes $OUT/30_derivation.txt
```

`derive-search-path.py` works as follows.

- **Tables, with a consistent pooler probe** (one `search_path` value on every connection, every name resolving the same way each time): the probe's resolution is the primary evidence for **every** table name, single-copy names included, because it is what the Go API's own connections resolve. The before/after deltas must agree with it: a write or a read counted on a copy other than the probe's is reported as `CONFLICT` and nothing is proposed until a person explains it (for example a dashboard session reading the stale copy during the window). A name that exists in some schema but that the probe cannot resolve is reported as `UNREACHABLE`: unreachable from Go, so every Go endpoint using it is broken today; it goes on the step 3 "broken in Go" list.
- **Tables, without a probe**: a single copy is taken as live but marked unconfirmed; a name in both schemas is decided by write deltas, else read deltas, when they point at exactly one copy; writes and reads pointing at different copies give `CONFLICT`; anything else is `UNDETERMINED`. Newest rows and sequence positions are reported as weak evidence only.
- **An inconsistent probe** means the Go API's resolution differs between pooled connections; no single order can reproduce it (`NO SINGLE ORDER`).
- Before/after evidence is discarded (and the reason printed) if `stats_reset` changed between the snapshots or any counter went down; repeat 3.4 in that case. Row facts with `rls_filtered = true` are never used, not even as a weak hint.
- `PROPOSED search_path: ...` is printed **only with a consistent probe**. A `probe_*.csv` without rows gives `PROBE FAILED` and no proposal. No probe file at all gives `PROVISIONAL (no probe): not recordable in section 6`, with the candidate order for information only. When several orders reproduce the table map, the one equal to the probe's observed search_path is listed first and proposed.
- The candidate orders in `06_resolve_*.csv` are checked against the **table** map only, and the proposal requires in addition that there is no `CONFLICT` or `UNDETERMINED` name. If none reproduces the map: stop and return to plan revision, as step 2's acceptance requires.
- **Enum types** are reported but never block (deviation D-2.1 below): for each type, the copy the live columns use, any `unused duplicate in <schema>; Next.js must not cast to it unqualified`, and, if the proposed order resolves an unqualified name to a copy the live columns do not use, the schema-qualified name Next.js must write.
- **Trigger functions** are not part of the order check at all: `CREATE TRIGGER` binds a trigger to the function's OID, so the search_path never decides which copy runs. The derivation lists, for every trigger on a live table, the exact function copy it calls, whether `proconfig` pins a `search_path` (if not, unqualified names in the body resolve through the session's search_path, that is through Next.js's `SET LOCAL search_path`), and flags triggers that call a function not on the application list.

It is a proposal; the result is recorded below by a person, with the evidence.

**Deviation D-2.1 from plan step 2 (plan line 444, "the acceptance check on a single reproducing search_path order applies to these too").** The deviation applies to enum types only: a type whose unqualified name the chosen order resolves to a copy the live columns do not use is a reported constraint on Next.js (write the cast schema-qualified), not a blocker, because the Go SQL contains no explicit enum cast and columns bind to their type by OID. Trigger functions are outside the check altogether: triggers bind to the function's OID, so the search_path never selects the copy that runs, and the unqualified names inside their bodies are covered by the session search_path that the table check already fixes. Introduced by the momus review of step 2.

Pointer: the plan file (`.plans/nextjs-rewrite.md`, step 2, line 444) is deliberately not edited by this step; this paragraph is the record of deviation D-2.1, and whoever next revises the plan should add a reference to it there.

### 3.7 Returning the output

Return the whole `OUT` directory. It contains schema DDL (function bodies included), role names, settings (redacted outside the allow-list), row counts and timestamps, but no table rows.

**The output can contain secrets even though no setting value leaks.** On Supabase, database webhooks are triggers whose arguments include the target URL and HTTP headers, typically `Authorization: Bearer <service key>`; they appear in the `dump_*.sql` files and in `12c_vote_side_triggers.csv` / `report.txt` (trigger definitions). Function bodies in the dumps can also embed keys or passwords (for example calls to `net.http_post` or `http_request`). Before sending the directory anywhere, search it, for example `grep -rnE 'eyJ|Bearer|sb_secret_|apikey|http_request|net\.http_|password' "$OUT"`, and replace any key with `<redacted>`; if a real key was exposed, the user should rotate it. Never commit the directory to the repository; only the resolved map below is committed.

## 4. How to interpret the output

1. `05_presence.csv` and `07_tables_in_both.csv`: names in one schema only are settled. Names in both need evidence.
2. `20_delta_before_after.txt`: the schema with write deltas for `user_sessions`/`user_accounts` is the live one for those tables.
3. `probe_*.csv`: the primary evidence (section 3.6). If the pooler applies `myschema,public`, the API's resolution equals `06_resolve_myschema_public.csv` for every name. Deltas that point at another copy are a `CONFLICT` to explain, not a tie-breaker.
4. `13_voter_status_signature.csv`: the live `voter_status` must have `digital_signature_url`, because the Go API selects it (`internal/electionvoter`, `internal/voting`). A copy without it is stale.
5. `09_row_facts.csv` and `11_sequences.csv`: the live copy normally has the newest `updated_at`/`created_at` and the sequence that keeps advancing. Weak evidence, used only to cross-check; rows with `rls_filtered = true` are printed as "RLS-filtered, not evidence".
6. `14b_enum_usage.csv`: which type schema the live tables' enum columns use. A same-named type in the other schema is a trap for any future unqualified cast; record both.
7. `15_functions.csv` and `15b_triggers.csv`: which function copy each live trigger calls (bound by OID) and whether it pins a `search_path`; the bodies are in the dumps. A trigger that calls a function outside the application list is probably a Supabase webhook or other add-on: check it for embedded keys (3.7).
8. `16_cross_schema_deps.csv`: a foreign key from a live table into the other schema means that "stale" copy is still in use.
9. `12*.csv`: the `now()`-default columns of `votes`, `tps_ballot_scans` and `vote_stats`, and whether `votes.created_at` exists. Any vote-side time column not already in the secrecy sub-plan is added to it before step 24.
10. `01_role_db_settings.csv`: a role-level or database-level `search_path` for the API role changes the default that applies if the pooler drops the startup parameter.
11. `17*.csv`: whether `anon`/`authenticated` can read or write any table through the Supabase Data API (exposure risk independent of this rewrite; report it to the user if found).
12. `02_settings.csv`: whether statement logging would capture vote-linking data (relevant for the secrecy sub-plan).
13. `18*.csv`: publications or slots that replicate vote tables elsewhere (relevant for the secrecy sub-plan: a replica keeps the linkable rows).

## 5. Local verification of the tooling (not production)

Run on 2026-12-20 against `postgres:16` in a throwaway container:

- `db/baseline/schema.sql` + `db/baseline/seed.sql` load with `ON_ERROR_STOP` and no error, both directly and through `db/docker-compose.yml` (31 tables in `public`, 1 in `myschema`, 5 seeded accounts).
- The unmodified Go API (`pemira-api`, built into a scratch directory, started from an empty working directory so `godotenv` finds no `.env`, configured only by environment variables pointing at the local database) started and logged in the seeded admin (`admin.local`), a student voter (`2000000001`) and a TPS operator (`operator.tps1`); a wrong password gave 401; authenticated voter and admin reads returned 200; one online vote returned 200 and wrote `public.votes`, `public.vote_tokens`, `public.voter_status` and `myschema.vote_stats`. This is the resolution the baseline assumes (A1 to A3), which is not yet known to be production's.
- `db/diagnostics/run-diagnostic.sh full` against the baseline: 0 statement errors; derivation proposes `myschema,public` (`public,myschema` also reproduces, because nothing is duplicated); the default `"$user",public` fails for `vote_stats`, all types and all trigger functions.
- `db/diagnostics/test/selftest.sh` (baseline + seed + `test/stale-duplicates.sql`, which adds an older copy of `voter_status` to `myschema`, a duplicate `public.candidate_status`, a publication, and a duplicate `public.sync_staff_from_voter` that the live `voters` trigger is re-pointed to): no write counter changed across the full diagnostic; a write under the diagnostic's settings was rejected; across admin login plus one vote through the Go API the deltas were `myschema.voter_status` +1 update and `public.votes`, `public.vote_tokens`, `myschema.vote_stats` +1 insert, `public.user_sessions` +2 inserts; with the pooler probe (run directly against the local server: `myschema,public` on every connection) the derivation gave `PROPOSED search_path: myschema,public`, `public,myschema` rejected for `voter_status`; the trigger bound to the `public` function copy and the unused duplicate type were reported without blocking (R2). In a second window, one foreign read of `public.voter_status` (standing in for a dashboard session) turned the verdict into `CONFLICT ... voter_status` with nothing proposed (R1). `test/test_derive.py` (11 crafted CSV cases: agreeing evidence; write on the other copy; read on the other copy; single-copy name the probe cannot resolve -> UNREACHABLE; inconsistent probe; trigger bound to a duplicate function; unused duplicate type; empty probe file -> PROBE FAILED; no probe -> PROVISIONAL only; stats reset -> deltas discarded; several reproducing orders -> the probe's order preferred): 11/11 pass. Result: SELFTEST PASS. Without `PROBE_BIN` the selftest expects and gets `PROVISIONAL (no probe)` and no proposal. A probe pointed at a closed port exits 1; its file then holds only the header row, which the derivation reports as `PROBE FAILED` if it is not removed.
- Against production the pooler probe has not been run: BLOCKED(P1).

## 6. Results

### 6.1 Per-name map — BLOCKED(P1)

To be filled from `30_derivation.txt` and the evidence files, and only from a run with a consistent pooler probe (a `PROVISIONAL (no probe)` result is not recordable). One row per name; "live" must name exactly one schema, or "absent", or, for a name the derivation reports as `UNREACHABLE`: write "unreachable from Go; physical copy in <schema>; on the step 3 broken-in-Go list" in the "Live copy" column, and add the name and the Go code that uses it to the step 3 "broken in Go" list.

| Kind | Name | In myschema | In public | Live copy | Stale copy | Evidence (file and value) | Baseline assumption |
|---|---|---|---|---|---|---|---|
| table | app_settings | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | branding_files | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | branding_settings | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | candidate_media | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | candidate_qr_codes | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | candidates | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | election_voters | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | elections | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | faculties | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | lecturer_positions | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | lecturer_units | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | lecturers | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | migration_history | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | registration_tokens | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | schema_migrations | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | staff_members | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | staff_positions | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | staff_units | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | students | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | study_programs | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | tps | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | tps_ballot_scans | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | tps_checkins | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | tps_qr | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | user_accounts | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | known write (3.4) | public |
| table | user_sessions | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | known write (3.4) | public |
| table | vote_stats | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | `DB_COMPARISON_FINAL_20251219.md` says myschema | myschema |
| table | vote_tokens | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | voter_status | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | `13_voter_status_signature.csv` | public |
| table | voter_tps_qr | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | voters | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | votes | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | | public |
| table | audit_logs | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | absent from listing and migrations | absent |
| table | tps_panitia | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | absent from listing and migrations | absent |
| table | voter_election_status | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | dead code only | absent |
| type | (each of the 10 enum types) | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | `14_enum_types.csv`, `14b_enum_usage.csv` | myschema |
| function | (each of the 4 trigger functions) | BLOCKED(P1) | BLOCKED(P1) | BLOCKED(P1) | | `15_functions.csv`, `15b_triggers.csv` | myschema |

### 6.2 Tables present in both schemas — BLOCKED(P1)

List from `07_tables_in_both.csv`, each with the live copy, the stale copy and the evidence.

### 6.3 The single search_path order — BLOCKED(P1)

To be recorded from `30_derivation.txt` with the evidence. If no order reproduces the map, step 2 stops here and the plan is revised. Baseline assumption meanwhile: `myschema, public`, the order the Go API requests.

### 6.4 Does the pooler apply the Go API's search_path? — BLOCKED(P1)

From `probe_pooler6543.csv` (section 3.5).

### 6.5 Role-level and database-level search_path — BLOCKED(P1)

From `01_role_db_settings.csv`.

### 6.6 Vote-side columns with now() defaults; votes.created_at — BLOCKED(P1)

From `12_vote_side_time_columns.csv`, `12b_votes_created_at.csv`, `12c_vote_side_triggers.csv`. Baseline (provisional): `votes.cast_at`, `tps_ballot_scans.scanned_at` and `vote_stats.updated_at` default to `now()`, all three already covered by the secrecy sub-plan; `votes.created_at` does not exist. Any further column found here is added to the sub-plan before step 24.

### 6.7 Data API exposure, statement logging, replication — BLOCKED(P1)

From `17*.csv`, `02_settings.csv`, `18*.csv`, and the dashboard's "Exposed schemas" setting.

## 7. After P1

1. Fill section 6 from the output, with the evidence for every row.
2. Regenerate `db/baseline/schema.sql` from `dump_schema_myschema.sql` and `dump_schema_public.sql` (owners and grants stripped), and **remove every trigger and every function that is not on the application list** (section 2: the 4 trigger functions and the triggers that call them); Supabase webhook triggers and add-on functions can carry service keys and do not belong in a local baseline. Replace A1 to A3 with the result, and rewrite `schema-baseline-diff.md` as real dump vs migrations.
3. Re-run `db/diagnostics/test/selftest.sh` and the Go API login check on the regenerated baseline (plan step 2 acceptance: the unmodified Go API starts and logs in a seeded admin and voter, using the same resolution as production).
4. Before the regenerated baseline is committed, run `grep -nE 'eyJ|Bearer|sb_secret_|apikey|http_request|net\.http_|password' db/baseline/schema.sql` and record the command and its output (expected: only the `password_hash` column of `user_accounts`) as evidence for the momus review.
5. Momus review of the regenerated baseline (plan, "Steps that require momus review").
