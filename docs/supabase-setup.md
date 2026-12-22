# Supabase setup (plan step 12)

Status: **operations 1 to 12 run on 2026-12-22; schema applied. Two results need reading with care, see "Results".** Momus approval and the
user's confirmation go in the record at the end before the first command marked **WRITES**.

No secret goes in this file: variable names, fingerprints, object names and counts only.

## Before starting

- The project is restored (dashboard shows it active).
- Docker runs locally (`db:drift:remote` starts a disposable `postgres:<the project's major version>`).
- Run everything from `pemira-next/`. Every command reads the shell first and then `.env.local`; a `DATABASE_URL`
  exported in the shell wins and, if it is not the project's pooler, makes the command refuse. Unset `PGHOST` and the
  other `PG*` variables.
- Every command first prints which project it is about to touch (`project abcd...`, the first four characters of the
  project ref; compare them with the dashboard's address) and, per variable, whether it came from the shell or from
  `.env.local`. If either is not what you expect, stop.
- **`pnpm dev:next` and `pnpm start` use whatever `.env.local` names: from the moment it exists they read and write the
  real project.** `pnpm dev` does not: it always uses the local PGlite database and the local storage stand-in
  (`PEMIRA_DEV_REMOTE_STORAGE=1` in the shell opts in to the real storage). The e2e stack never copies `.env*`.
- Rehearse any command by adding `--rehearse-local` with local values in the shell; `.env.local` is then ignored.
- Exit codes: 0 done or every check passed, 1 a check found something, 2 error, 3 refused.

`.env.local` (gitignored; `chmod 600 .env.local`):

| Variable | Value | Needed by |
|---|---|---|
| `DATABASE_URL` | the shared pooler in **transaction** mode, port 6543, user `postgres.<ref>`, password percent-encoded, ending in `?sslmode=verify-full` | every command but `storage:provision:remote`; the session-mode address (port 5432) is derived from it. No parameter may be repeated |
| `SUPABASE_DB_CA_FILE` | path of the CA certificate from the dashboard, Database Settings, SSL Configuration (not a secret) | the same |
| `SUPABASE_URL` | `https://<ref>.supabase.co`, same project | every command: it identifies the project and must match `DATABASE_URL` |
| `SUPABASE_SECRET_KEY` | secret key (or legacy service_role key) | `storage:provision:remote`, `access:check:remote --storage-probe` |
| `SUPABASE_PUBLISHABLE_KEY` | publishable key (or legacy anon key) | `access:check:remote` |
| `SUPABASE_MEDIA_BUCKET`, `SUPABASE_BRANDING_BUCKET`, `SUPABASE_SIGNATURE_BUCKET`, `SUPABASE_IMPORT_BUCKET` | four different names; defaults in `db/storage/buckets.json` | the same two |
| `APP_ORIGINS` | the app's origin first | `access:check:remote --storage-probe` |
| `JWT_SECRET`, `ACCOUNT_CODE_PEPPER` | new values, never the Go API's | the app; `check:secrets` |

### Creating the file

```sh
node scripts/create-env-local.mjs --from ../pemira-api/.env --ca-file <path of the CA certificate>
```

It copies by variable name and prints names, line numbers and adjustments, never a value. It finds the pooler
`DATABASE_URL` even where it is commented out, sets port 6543 and `sslmode=verify-full`, percent-encodes the password,
generates `JWT_SECRET` and `ACCOUNT_CODE_PEPPER` anew (the Go API's are not copied), and refuses an ambiguous source or
an existing `.env.local`. Do not open either file with a tool whose output is recorded (`cat`, `grep`, an editor
tool of an agent). `SUPABASE_PUBLISHABLE_KEY` is reported if the source lacks it: a person adds it with an editor.
Without `--ca-file` it leaves `SUPABASE_DB_CA_FILE` empty; if a command then says the certificate cannot be verified,
download it and set the path.

## The operations, in order

| # | Operation | Effect on the project |
|---|---|---|
| 1 | `node scripts/create-env-local.mjs ...` (above), then `pnpm check:secrets` | none (no network); note the fingerprints that may be recorded |
| 2 | `pnpm db:inspect:remote` | read-only |
| 3 | `pnpm db:drift:remote --bootstrap-only` | read-only |
| 4 | `pnpm db:migrate:remote` and `pnpm storage:provision:remote` | read-only: what 7 and 6 would do |
| - | **Stop.** Momus approval and the user's confirmation recorded below | |
| 5 | Dashboard, Integrations, Data API: turn **Enable Data API** off | **WRITES** (project setting; no command) |
| 6 | `pnpm storage:provision:remote --apply` | **WRITES** (creates four buckets) |
| 7 | `pnpm db:migrate:remote --apply` | **WRITES** (creates the schema, changes default privileges of `postgres`) |
| 8 | `pnpm db:drift:remote` | read-only |
| 9 | `pnpm access:check:remote` | **WRITE REQUESTS that change nothing**: per table of `public`, one read of zero rows and one `DELETE` whose filter (primary key is null) matches no row, both with the publishable key; the catalog part is read-only |
| 10 | `pnpm access:check:remote --storage-probe --browser` | as 9, and **WRITES**: up to five objects per private bucket under `pemira-probe/`, removed again. Two are uploads that must be refused: another content type, and one byte over the size limit (51,201 bytes for signatures, 10,485,761 for imports). If a limit is not enforced, that object is stored until the cleanup at the end of the run |
| 11 | `pnpm test:pooler` | **WRITES, rolled back** (temporary tables, and one table created and filled inside a rolled-back transaction) |
| 12 | `pnpm check:secrets <saved output files> <session transcript directories>` | none (no network) |

Operations 9 and 10 therefore also need the confirmation, like 5, 6, 7 and 11.

Not part of the sequence: `pnpm db:reset:remote` **WRITES: destroys everything in schema `public`**. A person runs it, in
their own terminal. **No agent runs it, and none may satisfy the terminal check through a pseudo-terminal** (`script`,
`expect`, `tmux`, a PTY tool).

Notes per operation:

- **2.** Record below whether the CA file (`SUPABASE_DB_CA_FILE`) was needed. If it was, the deployed app must get the
  CA before plan step 18. Exit 3 means something exists that is neither Supabase's nor this app's: stop and report. Until the first
  migration is applied that includes **every** bucket, also one with a configured name: nothing there is ours yet.
  (For the same reason it also exits 3 if run between operations 6 and 7.) Paste the tables into "Inspection" below.
  The major version is assumed to be 17. If it is not, change the target image first, in `scripts/db/docker-pg.mjs`
  (`TARGET_PG_IMAGE`), the `target-db` service of `db/docker-compose.yml`, `.github/workflows/ci.yml` and
  `tests/e2e/support/stack-next.ts` (`TARGET_IMAGE`), and rerun `pnpm db:drift:docker`, `pnpm test:schema:docker`,
  `pnpm test:integration:docker`, `pnpm test:contract` on a freshly reset `target-db`, and `pnpm test:e2e:next`.
- **3.** Compares the untouched project with `db/local/roles.sql` alone, which already holds the grants of the
  `supabase/postgres` image. Expected: no difference. **Only these may be mirrored into `db/local/roles.sql`** (a local
  file, never run on the project):
  - `postgres` as an explicit grantee: `USAGE` on schema `public`, and in its own default privileges on tables,
    sequences and functions. These survive migration 0001, so without them operation 8 would report them;
  - the API roles (`anon`, `authenticated`, `service_role`) holding `USAGE` on schema `public` but not `CREATE`;
  - default-privilege entries of `postgres` that are absent for the API roles (Supabase is making exposure opt-in).

  After such an edit rerun `pnpm db:drift:docker`, `pnpm test:schema:docker` and this command until it reports none.
  **Any other difference: stop and report.** Do not edit `roles.sql` to make it disappear.

  Default privileges of `supabase_admin`, and of no other role, are listed apart and are not a difference: `postgres`
  cannot change them and they apply only to objects `supabase_admin` creates. An object it owned in `public` would
  still be reported.
- **5.** The migrations also revoke every privilege of the API roles, so this is the second of two barriers. Doing it
  first means the tables are never exposed, not even for a moment.
- **6.** An existing bucket with other settings is reported and left alone; `--apply --update` corrects it.
  Buckets and objects are never deleted.
- **7.** Each migration is one transaction with its bookkeeping row; a failure leaves nothing of that file. Refused if
  `public` holds anything the runner did not make.
- **10.** `--browser` needs `pnpm exec playwright install chromium` once. The preflight line shows how Storage
  answers cross-origin requests (`*` or the origin echoed); record it below.
- **11.** Refuses while any vote row exists, sealed or not, or any election has voting open; there is no override.
- **`db:reset:remote`.** Refuses a database this app's runner did not make: no bookkeeping table, or an object in
  `public` that `postgres` does not own; no flag lifts that. Prints every object with its row count, refuses under the
  same rules as `test:pooler`, then names the project and asks for a phrase that must be typed in a terminal.
  `--destroy-votes` lifts only the voting refusal and asks for a different phrase. All rules are checked again under a lock just before the drop. Afterwards it applies the migrations, without a
  seed. Buckets, their objects and other schemas stay.

## Acceptance

| Criterion | Shown by |
|---|---|
| `db:drift:remote` reports no difference within `public`, privileges and default privileges included | operation 8 exits 0 |
| The publishable key can read or write no application table | operation 9: no privilege for `anon`, `authenticated`, `service_role` (`PUBLIC` included) in the catalog, and per table a read and a write request refused with a 4xx; the key itself is first shown to be valid. Rerun after every migration |
| An unauthenticated request for an object in a private bucket fails | operation 10: the object exists (read with the secret key), then three URL forms without a key and three with the publishable key fail |
| A browser on the app's origin can upload to a signed URL | operation 10, the Chromium lines |
| `test:pooler` passes every case | operation 11: "all 5 cases passed" |
| `test:pooler` and `db:reset:remote` refuse in each case | tested on Docker through the same code: `tests/integration/dbtools/remote-commands.test.ts` |
| No secret in this file, in output or in git | operation 12, next section |

If a Data API request is answered with a 5xx, operation 9 fails on purpose: an outage proves nothing. If that is how the
platform answers with the Data API off, record the code here and decide on it, rather than reading it as a pass.

## Checking secrets by fingerprint

`pnpm check:secrets` compares, in memory, each secret of `.env.local` (`DATABASE_URL` and its password,
`SUPABASE_SECRET_KEY`, `JWT_SECRET`, `ACCOUNT_CODE_PEPPER`, its predecessor, `CRON_SECRET`) with every file git tracks
or would add and every object in git's store, and prints only `NAME: fingerprint xxxxxxxx: not found` (or where).
To include command output, keep it outside the repository and pass the files. For operation 12 also pass the transcripts
of the agent sessions that took part, and the directories where their tools kept output, including the per-session
scratchpad root `/tmp/claude-1000/s/`. Run it before a reboot clears `/tmp`:

```sh
pnpm db:inspect:remote 2>&1 | tee /path/outside/the/repo/inspect.log
pnpm check:secrets /path/outside/the/repo/inspect.log ~/.claude/projects/-home-noah-project-pemira-project /tmp/claude-1000/-home-noah-project-pemira-project /tmp/claude-1000/s/
```

The fingerprint is 8 hex characters of scrypt over the value with a fixed salt: equal values give equal fingerprints on
any machine, so two places are compared by name and fingerprint without showing a value. If a secret is found, rotate it.

Do not record the fingerprints of `DATABASE_URL` and of its password: a password chosen by a person can be guessed
against even a short fingerprint. The others are random and may be recorded.

## Record (to be filled in at execution)

- Momus approval: 2026-12-22, round 2, APPROVE (scripts and write list)
- Project confirmed: `iyih...`, every value from `.env.local`; matches the address the user put in `pemira-api/.env`
- User's confirmation before the first write: 2026-12-21, the user, "ok aplly to supabase" (step 12 as a whole); removal of `rls_auto_enable()` approved 2026-12-22
- Fingerprints: `SUPABASE_SECRET_KEY` bd92e97d, `JWT_SECRET` dfa3bd88, `ACCOUNT_CODE_PEPPER` e469a0d2
- CA file needed: yes. `db/certs/supabase-prod-ca-2021.crt` (public, valid to 2031-04-26), downloaded from Supabase's download host and identical to the copy in the source of the Supabase CLI. The deployed app carries it in its code since step 18 (`docs/vercel-setup.md`)
- Data API disabled: 2026-12-22, by the user
- Cross-origin behaviour of Storage: the preflight answers 200 with `access-control-allow-origin: *`
- Results of operations 6 to 12: 2026-12-22, see "Results"

### Inspection

PostgreSQL version: 17.12

| Schema | Owner | Table | Rows |
|---|---|---|---|
| auth | Supabase | audit_log_entries | 0 |
| auth | Supabase | custom_oauth_providers | 0 |
| auth | Supabase | flow_state | 0 |
| auth | Supabase | identities | 0 |
| auth | Supabase | instances | 0 |
| auth | Supabase | mfa_amr_claims | 0 |
| auth | Supabase | mfa_challenges | 0 |
| auth | Supabase | mfa_factors | 0 |
| auth | Supabase | mfa_recovery_code_sets | 0 |
| auth | Supabase | mfa_recovery_codes | 0 |
| auth | Supabase | oauth_authorizations | 0 |
| auth | Supabase | oauth_client_states | 0 |
| auth | Supabase | oauth_clients | 0 |
| auth | Supabase | oauth_consents | 0 |
| auth | Supabase | one_time_tokens | 0 |
| auth | Supabase | refresh_tokens | 0 |
| auth | Supabase | saml_providers | 0 |
| auth | Supabase | saml_relay_states | 0 |
| auth | Supabase | schema_migrations | 85 |
| auth | Supabase | scim_tokens | 0 |
| auth | Supabase | scim_users | 0 |
| auth | Supabase | sessions | 0 |
| auth | Supabase | sso_domains | 0 |
| auth | Supabase | sso_providers | 0 |
| auth | Supabase | users | 0 |
| auth | Supabase | webauthn_challenges | 0 |
| auth | Supabase | webauthn_credentials | 0 |
| extensions | Supabase | (no tables) | |
| graphql | Supabase | (no tables) | |
| graphql_public | Supabase | (no tables) | |
| pgbouncer | Supabase | (no tables) | |
| public | public | (no tables) | |
| realtime | Supabase | messages | 0 |
| realtime | Supabase | schema_migrations | 101 |
| realtime | Supabase | subscription | 0 |
| storage | Supabase | bucket_lifecycle_states | 0 |
| storage | Supabase | buckets | 1 |
| storage | Supabase | buckets_analytics | 0 |
| storage | Supabase | buckets_vectors | 0 |
| storage | Supabase | lifecycle_abandoned_artifacts | 0 |
| storage | Supabase | migrations | 84 |
| storage | Supabase | objects | 0 |
| storage | Supabase | s3_multipart_uploads | 0 |
| storage | Supabase | s3_multipart_uploads_parts | 0 |
| storage | Supabase | vector_indexes | 0 |
| vault | Supabase | secrets | 0 |

Objects in public (without extension members): 1 FUNCTION

| Bucket | Visibility | Objects |
|---|---|---|
| pemira | private | 0 |

Schema public: owner pg_database_owner; PUBLIC=USAGE anon=USAGE authenticated=USAGE pg_database_owner=CREATE,USAGE postgres=USAGE service_role=USAGE

| Default privileges of | In schema | On | Granted |
|---|---|---|---|
| postgres | public | functions | anon=EXECUTE authenticated=EXECUTE postgres=EXECUTE service_role=EXECUTE |
| postgres | public | sequences | anon=SELECT,UPDATE,USAGE authenticated=SELECT,UPDATE,USAGE postgres=SELECT,UPDATE,USAGE service_role=SELECT,UPDATE,USAGE |
| postgres | public | tables | anon=DELETE,INSERT,MAINTAIN,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE authenticated=DELETE,INSERT,MAINTAIN,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE postgres=DELETE,INSERT,MAINTAIN,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE service_role=DELETE,INSERT,MAINTAIN,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE |
| supabase_admin | public | functions | anon=EXECUTE authenticated=EXECUTE postgres=EXECUTE service_role=EXECUTE |
| supabase_admin | public | sequences | anon=SELECT,UPDATE,USAGE authenticated=SELECT,UPDATE,USAGE postgres=SELECT,UPDATE,USAGE service_role=SELECT,UPDATE,USAGE |
| supabase_admin | public | tables | anon=DELETE,INSERT,MAINTAIN,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE authenticated=DELETE,INSERT,MAINTAIN,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE postgres=DELETE,INSERT,MAINTAIN,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE service_role=DELETE,INSERT,MAINTAIN,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE |

### Open before operation 5

- `public.rls_auto_enable()` with the event trigger `ensure_rls`, both owned by `postgres`: Supabase's "automatic RLS"
  option. It enables row level security on every new table of `public`. Operations 2, 3 and 4 stop on it.
  **Removed 2026-12-22 with the user's approval** (`DROP EVENT TRIGGER ensure_rls; DROP FUNCTION public.rls_auto_enable()`,
  one transaction, after checking the body hash). Afterwards operation 3 reports no difference (exit 0), operation 4
  lists `0001_init.sql` as pending (exit 0), and operation 2 stops only on the bucket `pemira`.
- Bucket `pemira` (private, empty): made by the user, stays untouched; the app uses its own four buckets.
- The Data API is on (it answers with the secret key and lists only `/rpc/rls_auto_enable`).
- `SUPABASE_PUBLISHABLE_KEY` is not set yet.
- Apart from that function, operation 3 found no difference from `db/local/roles.sql`.

### Results

| # | Exit | Result |
|---|---|---|
| 6 | 0 | four buckets created |
| 7 | 0 | `0001_init.sql` applied |
| 8 | 0 | no difference within `public` (Docker and the project both PostgreSQL 17.12) |
| 9, 10 | 1 | catalog: the API roles hold no privilege; key valid; every storage check ok, probe objects removed. The 60 table requests got 503 `PGRST002`, see below |
| 11 | 1, then 0 | with the default limits, from Indonesia, 4 of 5 cases passed (4 runs); with `DB_ACQUIRE_TIMEOUT_MS=15000` all 5 |
| 12 | 0 | clean; saved outputs and session transcripts included |

- **503 `PGRST002`** is how the platform answers table requests with the Data API off (the same before and after the
  schema was applied). It proves nothing about access, so access was tested in the database itself: as `anon`,
  `authenticated` and `service_role`, a `SELECT`, `DELETE`, `INSERT` and `TRUNCATE` on each of the 30 tables, rolled
  back. All 360 were refused (SQLSTATE 42501). Row level security is on for all 30 tables, with no policy.
- **Pooler, "unnamed parameters"**: 60 queries over 3 clients. From Indonesia a connection takes about 1.4 s and a round
  trip 0.21 s, so the last queries wait longer than the default 3 s. To be repeated with the default limits from the
  deployed app's region (step 18).
