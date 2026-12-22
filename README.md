# pemira-next

Next.js 16 (App Router, TypeScript strict, pnpm) rewrite of PEMIRA, hosted on Vercel.
**New here? Start with [docs/app-flow.md](docs/app-flow.md)**: how an election runs, who does what, and test accounts to try it.
Plan: `../pemira-project/.plans/nextjs-rewrite.md`.

## Ownership

- Runbook owner: **TBD by user**
- Closing voting, also when it hangs: `docs/closing-voting.md`
- Deviation register owner (`docs/parity/deviations.md`): **TBD by user**

## Commands

- `pnpm dev`: the local PGlite database, a storage stand-in and `next dev`, started and stopped together. No Docker needed. It uses neither the database nor the storage that `.env.local` names (`PEMIRA_DEV_REMOTE_STORAGE=1 pnpm dev` opts in to its storage). **`pnpm dev:next` (plain `next dev`) and `pnpm start` do use them: with the real project's values in `.env.local` they read and write the real project.**
- `pnpm build` / `pnpm start`
- `pnpm lint`, `pnpm typecheck`, `pnpm test` (unit)
- `pnpm auth:measure`, `pnpm auth:bench`: scrypt measurement and the twenty-verifications latency check, meant for a container limited to one CPU (`docs/auth-hashing.md`)
- Database and test commands: see "Local databases" and "Test suites" below.

## Local databases

| Command | What it does |
|---|---|
| `pnpm db:dev` | PGlite dev database on `127.0.0.1:54331` (`PGLITE_PORT`), data in `.pglite/data` (gitignored, `PGLITE_DIR` relocates it). Applies pending migrations at start. A second start fails with a message naming the running pid. |
| `pnpm db:reset` | Recreates a local database from empty: role bootstrap `db/local/roles.sql`, then `db/migrations/*`. Default: deletes and rebuilds `.pglite/data` (refused while the dev server runs). With `DATABASE_URL` (or `--url`, `PGHOST`) pointing at a local Docker Postgres: `DROP DATABASE ... WITH (FORCE)` and recreate. `--seed` also loads the target seed. |
| `pnpm db:migrate` | Applies pending migrations to the same targets (`--status` lists applied and pending). |
| `pnpm db:seed` | Loads the target seed `tests/contract/seed/target.ts` (plan step 13): the oracle seed's entities with the same ids on the target schema, accounts hashed by `src/server/auth/password.ts` and activated (fixture password `local-dev-only`). `pnpm db:reset --seed` does both. `pnpm test:contract:seed-ids` (with `DATABASE_URL` of a seeded local database) checks that every seeded id the goldens reference exists. |
| `pnpm db:unstick` | Frees a stuck dev database without deleting data: drops every connection of a running server (rolls back an open transaction), or removes the lock of a dead one. `--force` stops a server that does not answer. |
| `pnpm db:drift` | Drift check: the migrations from empty on an in-memory PGlite and on a scratch database of the Docker Postgres in `PEMIRA_DRIFT_DATABASE_URL`, normalised catalogs compared (exit 1 on any difference). `pnpm db:drift:docker` starts a disposable `postgres:17` for it. |

Rules shared by all of them:

- **Local hosts only.** `db:reset`, `db:seed`, `db:migrate` and the integration test setup refuse a database whose host is not `localhost`, `127.0.0.0/8`, `::1` or a Unix socket, whether the host comes from the URL, from `PGHOST`/`PGHOSTADDR` or from a `host=`/`hostaddr=` parameter (`scripts/db/lib/local-hosts.mjs`). The remote commands (next section) are separate. This guard is separate from `scripts/check-no-prod-db-host.ts`.
- **`.env` files are not read** by these commands; they act only on the shell's environment. `pnpm dev` always points Next.js at PGlite (`DATABASE_URL` set to it, `DB_POOL_MAX=1`) and ignores a `DATABASE_URL` in `.env.local` with a notice.
- **Migrations** (`scripts/db/lib/migrate.mjs`): plain SQL files `NNNN_name.sql`, no psql meta-commands, each applied in its own transaction with its row in `public.pemira_schema_migrations`. That table is created before the first migration (so `0001` revokes its grants too) and stores a sha256 per file (CRLF normalised). The runner refuses to run if an applied file changed, disappeared, or a pending file sorts before an applied one. The role bootstrap runs only on PGlite/Docker, only on a fresh database.
- **Docker image tags.** Oracle (Go API, goldens): `postgres:16`, compose service `db`, frozen. Target (this app's schema): `postgres:17`, compose service `target-db` (port 54330), CI services, `scripts/db/docker-pg.mjs`, the Next-mode e2e stack. The Supabase project's version is not known yet (no connection has succeeded); 17 is assumed until `pnpm db:inspect:remote` reports it (`docs/supabase-setup.md`).

### Commands for the Supabase project (plan step 12)

Order, variables and what each one writes: **`docs/supabase-setup.md`**. Only these commands may reach a non-local host.

| Command | What it does |
|---|---|
| `pnpm db:inspect:remote` | Read-only: version, schemas, tables and row counts, buckets, grants and default privileges. Names and counts only. |
| `pnpm db:migrate:remote [--apply]` | Applied and pending migrations; with `--apply` applies them through the session-mode pooler, never with `db/local/roles.sql`. |
| `pnpm db:drift:remote [--bootstrap-only]` | Read-only: schema `public` against a Docker catalog built from `db/migrations`, privileges and default privileges included. |
| `pnpm storage:provision:remote [--apply [--update]]` | The buckets of `db/storage/buckets.json`. |
| `pnpm access:check:remote [--storage-probe [--browser]]` | The publishable key opens no table; private objects are private. |
| `pnpm test:pooler` | The pooler-specific cases, through `src/server/db.ts`. |
| `pnpm db:reset:remote [--destroy-votes]` | Drops everything in `public` and migrates again. Needs a typed phrase. |
| `pnpm check:secrets [file ...]` | No secret of `.env.local` in the work tree, in git or in the given files; prints fingerprints. |
| `pnpm check:secrets --client [build directory]` | No value of `.env.local` in what a browser can download from a finished build. |

They read `DATABASE_URL` and `SUPABASE_*` from the shell or `.env.local`, accept nothing but the Supabase shared
pooler and `https://<ref>.supabase.co` of one project, verify TLS, and never print a value (`scripts/db/lib/remote-env.mjs`,
`redact.mjs`). `--rehearse-local` runs the same code against a local database or storage stand-in and then ignores
`.env.local`. `db:reset:remote` and `test:pooler` refuse while any vote row exists or any election has voting open
(`scripts/db/lib/voting-guard.mjs`; the rules: `src/server/preview/voting-rules.mjs`). Tests: `scripts/db/lib/remote-env.test.ts`, `tests/integration/dbtools/remote-commands.test.ts`
(Docker leg), `tests/integration/dbtools/storage-remote.test.ts`.

### PGlite (recorded on `@electric-sql/pglite` 0.6.3, `@electric-sql/pglite-socket` 0.3.4, both pinned)

- Reports `PostgreSQL 19.0 (PGlite 0.6.3) on wasm32-unknown-emscripten`, `server_version_num` 190000. Catalog differences against 17 (NOT NULL rows in `pg_constraint`) are folded away by the drift check.
- One backend. The socket server lets several connections in (8 by default) but serialises them: while one connection is inside a transaction, every other one waits, including new connections that are still logging in.
- One process per data directory. PGlite has no lock of its own (a second process hangs), so `.pglite/server.lock` is taken by `db:dev`, `db:reset` and `db:migrate`/`db:seed` on the directory; a lock of a dead process is removed by the next start and the data kept.
- Killed mid-transaction (`kill -9`): the next start recovers committed data from the WAL; the open transaction is lost. Tested in `tests/integration/dbtools/pglite-server.test.ts`.
- A client that disconnects mid-transaction is rolled back by pglite-socket. A client that stays connected with a transaction open blocks everyone: the dev server rolls it back after `PGLITE_IDLE_TX_TIMEOUT_MS` (default 30000; 0 = off) of silence, and `pnpm db:unstick` does it at once.
- **`idle_in_transaction_session_timeout` is unusable on PGlite**: when it fires it terminates the only backend and the Node process stops responding (the next query never returns; even timers stop). The dev server therefore never sets it, and overrides it to 0 with a warning if `ALTER SYSTEM` put it in the data directory. (`ALTER DATABASE ... SET` is not applied by PGlite at all; `ALTER SYSTEM` is.) Recorded by a test.
- `statement_timeout` is accepted but not enforced (`pg_sleep(1)` with a 300 ms timeout completes).
- The app's pool (`src/server/db.ts`) lives on `globalThis`, so hot reload keeps one pool (one connection with `DB_POOL_MAX=1`), and has an `error` listener, so a dropped idle connection (`db:unstick`, a restart) does not crash `next dev`.

## Test suites

The per-suite table of the plan ("Databases: which one for what"), with the commands:

| Use | Database | Command |
|---|---|---|
| Local development | PGlite via the socket server, `.pglite/` | `pnpm db:reset && pnpm dev` |
| Unit tests | none | `pnpm test` |
| Integration tests of server modules | PGlite in memory locally; PGlite **and** Docker Postgres in CI (matrix) | `pnpm test:integration` (PGlite) · `pnpm test:integration:docker` (disposable `postgres:17`) · or `PEMIRA_TEST_DB=docker PEMIRA_TEST_DATABASE_URL=postgres://postgres:localdev@127.0.0.1:54330/pemira pnpm test:integration` against compose `target-db` |
| Schema rules (secrecy catalog rule, privileges, RLS, constraints) | PGlite and a disposable `postgres:17` | `pnpm test:schema` (PGlite) · `pnpm test:schema:docker` (both; sets `PEMIRA_TEST_DOCKER=1`) |
| Golden recording (Go oracle) | Docker `postgres:16`, oracle baseline + oracle seed. Never PGlite, never Supabase | frozen; see `tests/contract/README.md` |
| Contract comparison (Next.js against frozen goldens) | Docker Postgres 17, target schema, target seed | `DATABASE_URL=postgres://...@127.0.0.1:54330/pemira pnpm db:reset --seed && pnpm test:contract:seed-ids && pnpm test:contract` (CI job `contract`). Table snapshots are compared on the columns common to both schemas only; deviations: `docs/parity/deviations.md`; routes that are not ported: `docs/parity/not-ported.md`. The full scenario against the goldens runs in the integration suite (`tests/integration/contract/full-golden.test.ts`) |
| Route-registry sweep (no per-candidate count before sealing) | PGlite locally; PGlite and Docker in CI | `pnpm test:sweep` (also part of `pnpm test:integration`; CI step "Route-registry sweep"). Gate of every API step from 13 on |
| End-to-end | Docker `postgres:17`, target schema; storage stand-in with the real bucket limits; production Next.js build | `pnpm test:e2e:next` (see `tests/e2e/README.md`; stack: `tests/e2e/support/stack-next.ts`, ports 55437/18088/3107) |
| Concurrency and locking | Docker Postgres only | the Docker leg of `test:integration` (`tests/integration/server/voting-concurrency.test.ts`; harness `tests/integration/support/concurrency.ts`; more with steps 23, 28, 31) |
| Vote secrecy | Docker Postgres only | the Docker leg of `test:integration` (`tests/secrecy/`: attacks on the stored data, link probe, chance bound) |
| Migration drift check | PGlite and Docker Postgres on every CI run; Supabase by `pnpm db:drift:remote` | `pnpm db:drift:docker` (or `PEMIRA_DRIFT_DATABASE_URL=... pnpm db:drift`); CI job `drift`; remote: `pnpm db:drift:remote` |
| Pooler-specific smoke suite | Supabase project only, run explicitly | `pnpm test:pooler`: unnamed parameters; a transaction on a checked-out client; no session state; pool exhaustion answered with 503; a 20,000-row transaction (`--rehearse-local` runs them on Docker) |
| Capacity rehearsal | Deployed Vercel + Supabase | step 36 |

CI (`.github/workflows/ci.yml`): `checks` (lint, `check:fetch`, `check:tokens`, typecheck, unit, build), `drift`, `integration` (matrix `pglite`, `docker`, then the route sweep), `contract` (target schema through the runner, the target seed, the golden-id check, the contract unit tests).

Storage stand-in: `tests/e2e/support/supabase-stub.mjs`. Without arguments it accepts any bucket without limits or authentication. With `--buckets db/storage/buckets.json` it enforces the bucket configuration that step 12 creates in Supabase (size limits, allowed content types, public/private) the way `supabase/storage` does (HTTP 400 with `statusCode` "413"/"415" in the body), signed upload and download URLs, and answers CORS for any origin like the real service. `pnpm dev` starts it on port 18089 when `SUPABASE_URL` is not configured.

## Environment

Copy `.env.example` to `.env.local` and fill it in. Env is validated at server boot
(`src/instrumentation.ts`, `src/env/schema.ts`); missing required values fail fast with a clear message naming
them. `NEXT_PUBLIC_*` values are inlined at build time. Never commit `.env*` (except `.env.example`).

Server variables (step 13): required `DATABASE_URL`, `JWT_SECRET` (>= 32), `ACCOUNT_CODE_PEPPER` (>= 32, same in
Preview and Production), `APP_ORIGINS` (comma-separated origins), `SUPABASE_URL`, `SUPABASE_SECRET_KEY`,
`SUPABASE_MEDIA_BUCKET`, `SUPABASE_BRANDING_BUCKET`, `SUPABASE_SIGNATURE_BUCKET`, `SUPABASE_IMPORT_BUCKET`;
optional `DB_POOL_MAX` (3), `DB_QUERY_TIMEOUT_MS` (15000), `DB_ACQUIRE_TIMEOUT_MS` (3000),
`ACCOUNT_CODE_PEPPER_ID` (k1), `ACCOUNT_CODE_PEPPER_PREVIOUS` + `_PREVIOUS_ID` (rotation), `CRON_SECRET`
(production cron), `PREVIEW_CHECK_SECRET` (previews only, `docs/vercel-setup.md`). `pnpm dev` fills local values for the ones left empty.

## Server foundation (`src/server/`, plan step 13)

| Module | What it gives every later step |
|---|---|
| `db.ts` | the one pool (on `globalThis`, `attachDatabasePool`), `query()` outside transactions, `withTx(fn, { retry })`, `retryOnConflict` (one retry on 40P01/40001), type parsers (int8 -> number, numeric -> exact text with `numericToNumber`, date -> `YYYY-MM-DD`, timestamp without zone -> UTC `Date`), client-side `query_timeout`, acquisition within `DB_ACQUIRE_TIMEOUT_MS` with backoff, then `DbUnavailableError` (503 + `Retry-After`). A pool query or nested `withTx` inside `withTx` throws `PoolQueryInsideTransactionError` (and ESLint refuses it) |
| `locks.ts`, `lock-ledger.ts` | the lock table as named helpers (`lockRoll` with `ROLL_ADVISORY_LOCK_NAMESPACE`, `lockElectionKeyShare`, `lockElectionForUpdate`, `lockElectionForUpdateNoWait`, `lockVoters`, `lockVoterStatus`, `lockOpenCheckins`, `lockCheckins`, `lockAccounts`, `lockSessionsOfAccounts`); a call that breaks the global order or upgrades the election lock throws `LockOrderError` before locking |
| `http/` | envelope `{data}` / `{code,message[,details]}`, `ApiError` helpers, error mapping (`toErrorResponse`), caching policy (`private, no-store` by default; `publicShort()` for public GETs, never for a request with credentials), `route()` wrapper (request id, params, mapping, `audit5xx`) |
| `clock.ts` | `now()`, `withClock()`, `manualClock()`, `jakartaMidnight()` |
| `audit.ts` | `writeAudit(tx or null, entry)`; refuses any row pairing a voter with a candidate |
| `storage.ts` | Supabase Storage over `fetch` (upload, download, remove, signed upload URL, signed download URL, public URL); same calls against `tests/e2e/support/supabase-stub.mjs` |
| `auth/password.ts` | scrypt hash/verify, parameters encoded in the hash (`$scrypt$ln=..,r=..,p=..$salt$key`), `maxmem` set; step 14 parameters N=2^15, r=8, p=1 (measured, `docs/auth-hashing.md`), at most `PASSWORD_HASH_CONCURRENCY` derivations at once, `scryptComputations()` instrumentation |
| `auth/token.ts` | `jose` HS256 access tokens, 15 min, Go's claim names (numeric `sub`, `role`, `iat`, `exp`, `voter_id`, `tps_id`, `lecturer_id`, `staff_id`) plus `sid` (session id); cookie names `pemira_access`, `pemira_refresh` |
| `auth/require-auth.ts` | `requireAuth(req, "any" \| "student" \| "admin" \| "tpsOperator" \| "adminOrTpsOperator" \| roles[])`: token from the `pemira_access` cookie only, Go's 401 codes (UNAUTHORIZED, TOKEN_EXPIRED, INVALID_TOKEN), one indexed query for an active account and an unrevoked, unexpired session (401 SESSION_REVOKED), the account of the page (409 ACCOUNT_MISMATCH), role from the account row, Go's 403 messages |
| `db-connection.ts`, `supabase-ca.ts` | how the pool connects: the string as it is for a local host (`local-hosts.cjs`), verified TLS with Supabase's own CA for every other one |
| `preview/` | `POST /api/preview/checks` (plan step 18): the pooler cases, shared with `pnpm test:pooler`, and the hashing cost, on a preview deployment only |
| `http/origin.ts`, `http/redirect.ts` | the `Origin` allow-list `route()` applies to every non-GET request (403 `ORIGIN_NOT_ALLOWED`; `APP_ORIGINS`, plus the deployment's own URLs on a preview); `sameOriginPath()` for redirect targets |
| `auth/session.ts` (with `refresh-token.ts`, `cookies.ts`, `user.ts`) | `signIn`, `refreshSession` (rotation under the account's lock, 10 s grace that returns the same successor, replay revokes every session of the account), `logout`, the voter session limit; routes `POST /auth/login`, `GET /auth/me`, `POST /auth/logout`, `POST` and `GET /auth/refresh` (plan step 15) |
| `auth/account-codes.ts` | activation and reset codes on `account_tokens` (plan step 17): `issueAccountCodes(tx, ...)` for one or many accounts (optional batch id, live codes kept or replaced), `issueVoterCode` (`POST /admin/voters/{voterID}/reset-code`), `setPasswordWithCode` (`POST /auth/set-password`). Stored as an HMAC under `ACCOUNT_CODE_PEPPER` with its key id; the pepper rotation is described at the top of the file. Format and link: `src/utils/accountCode.ts` |
| `auth/throttle.ts` | `auth_throttle` counters: (identifier, IP) strict, identifier loose (admin unlock), IP per minute, global hashing cap per minute (503 + Retry-After); `attemptPassword` = counters, lookup, no hash for unknown/no-password, cap, verify; `adminUnlock`, `pruneThrottle`, `clientIp`. Limits in env, checked at start-up |

Client: `src/utils/apiClient.ts` (`apiFetch`, `apiFetchBlob`, `apiFetchResponse`, `orNullOn404`, legacy
`apiRequest`) is the only code that calls `/api/v1`; `pnpm check:fetch` fails on any other `fetch(` in `src/`.
ESLint forbids client code importing `src/server/**` or `src/env/server`. Ported routes: `GET /health`,
`GET /api/v1`. Nothing forwards an unknown `/api/v1` path: it is a 404.

Sessions in the browser (plan step 16):

- The tokens are in httpOnly cookies and nowhere else. `pnpm check:tokens` (CI) fails if `Authorization` or a token
  parameter appears in `src/` outside the wrapper; the exceptions are listed in `scripts/check-session-tokens.mjs`.
- `src/state/session.ts` is the one store (`loading | authenticated | anonymous`), read through `useSession`,
  `useVotingSession` (voters) and `useAdminAuth`. `localStorage['pemira.signedIn']` holds only a time: it spares
  anonymous visitors of public pages a request and tells other tabs about a sign-out. Every sign-out goes through
  `useSignOut`, which ends the session on the server first, hides the page and then loads a new one. A page that holds
  something that cannot be fetched again declares it with `useUnsaved`; the sign-out asks before it ends the session.
- A page belongs to the first account the server names, for as long as it is loaded. `apiFetch` sends that account in
  `X-Expected-Account`; `requireAuth` refuses the request (409 `ACCOUNT_MISMATCH`) when the cookies belong to somebody
  else by now, and any write without the header. A script that writes to the API has to send it too.
- `src/utils/apiClient.ts` refreshes on a 401 of the session and repeats the request once. A body that cannot be sent
  twice (form data, a file, a stream) is preceded by a refresh unless the access token is known to be fresh.
- `src/proxy.ts` redirects protected pages at the HTTP level by the role in the access cookie; an expired cookie goes
  to `GET /api/v1/auth/refresh`, the proxy never rotates a token. Its matcher leaves out the API, assets, public pages
  and `/admin/login`. It is a convenience for navigation: authorization is `requireAuth` in every handler. Who may
  open what is in `src/config/access.ts`, shared with the client guards (`src/router/SessionGuard.tsx`).

Public reads (plan step 20), no auth, public short cache (`publicShort`; master data 300 s, the photo 60 s):
`GET /meta/faculties-programs`, `GET /master/{faculties,study-programs,lecturer-units,lecturer-positions,staff-units,staff-positions}`
(`src/server/master`); `GET /elections`, `GET /elections/current`, `GET /elections/{id}/phases|timeline`
(`src/server/election`: `phase.ts` derives phases and the lazy transition from an injected instant; `public.ts`
applies the lazy status update in its own short transaction, never inside another lock); `GET
/elections/{id}/candidates[/{candidateID}]` and `.../{candidateID}/media/profile` (`src/server/candidate`: no
per-candidate number, the photo proxied from the media bucket). Golden comparison on the target seed:
`tests/integration/contract/public-reads-golden.test.ts` (part of `pnpm test:integration`).

## Vercel

Project, region, variables per scope, the checks from inside a function and how to take a preview down:
`docs/vercel-setup.md`.
