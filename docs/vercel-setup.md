# Vercel setup (plan step 18: a private preview)

No secret goes in this file: variable names, fingerprints, region and results only. Facts about Vercel checked in its
documentation on 2026-12-22.

**What is uploaded** is decided by `.vercelignore`, an allowlist: the CLI does not read `.gitignore`, and of the env files
it leaves out only `.env.local` and `.env.*.local` by itself. `vercel deploy --dry` prints the list without uploading.
**The first deployment of a new Vercel project is always production**, also with `--target=preview`; a blank page used
that up on 2026-12-22. Never run `vercel link` or `vercel env pull` in this folder: they can overwrite `.env.local`.

## What is set up

| Setting | Value | Where |
|---|---|---|
| Team, project | Hobby team, project `pemira-next`; no Git connection, so nothing deploys by itself | dashboard or CLI |
| Framework | Next.js, Node.js runtime, no `output: 'standalone'` | preset |
| Function region | Dublin, `dub1`, next to the Supabase project. Hobby allows one region | `regions` in `vercel.json` |
| Node.js | 24.x, the version everything is tested on. New projects get 26.x | project settings, or `engines.node` in `package.json` |
| System environment variables | exposed (the default): the app reads `VERCEL_ENV`, `VERCEL_URL`, `VERCEL_BRANCH_URL`, `VERCEL_REGION` | project settings |
| Protection | Vercel Authentication on preview deployments | project settings, Deployment Protection |
| Cron | none until step 35 | |

**Preview and production share one Supabase project**, by the user's decision (2026-12-22). A preview therefore reads
and writes the data an election would use. For this reason a preview is private, its test administrator is taken away
again, and nothing is tried out on a preview once a real roll is loaded or voting is near.

## Variables

Secrets are added as sensitive variables, from `.env.local`, without printing them (no value on a command line, in a log
or in a transcript).

| Name | Preview | Production | Note |
|---|---|---|---|
| `DATABASE_URL` | yes | yes | secret; the transaction pooler, port 6543, `?sslmode=verify-full` |
| `SUPABASE_URL` | yes | yes | |
| `SUPABASE_SECRET_KEY` | yes | yes | secret |
| `SUPABASE_MEDIA_BUCKET`, `SUPABASE_BRANDING_BUCKET`, `SUPABASE_SIGNATURE_BUCKET`, `SUPABASE_IMPORT_BUCKET` | yes | yes | |
| `JWT_SECRET` | yes | yes | secret |
| `ACCOUNT_CODE_PEPPER` | yes | yes | secret; **the same value** in both, because they share the database |
| `APP_ORIGINS` | yes | yes | required and never empty: the production origin. A preview adds its own URLs by itself |
| `UV_THREADPOOL_SIZE` | yes | yes | `6` |
| `NEXT_PUBLIC_ELECTION_ID` | yes | yes | not a secret; must be there **when the build runs** |
| `PREVIEW_CHECK_SECRET` | yes | **no** | secret, new, at least 32 characters; only while the checks are needed |
| `CRON_SECRET` | **no** | step 35 | secret |

- Not set: `SUPABASE_DB_CA_FILE` and `SUPABASE_PUBLISHABLE_KEY` (only the `*:remote` commands read them), `DB_*` and
  `AUTH_*` (defaults), `NEXT_PUBLIC_FALLBACK_VOTING_START` (optional).
- **Needed at build time: `NEXT_PUBLIC_ELECTION_ID` only.** `next build` passes with an empty environment; no secret is
  read during a build. Without that variable the build still succeeds and the browser code falls back to election 1, but
  the server refuses to start: every request answers 500, and the log names the variable. It is inlined, so a change
  needs a new deployment.
- A changed variable reaches a deployment only when it is deployed again.

## TLS to the database

Supabase signs the pooler's certificate with its own authority, which Node does not know. The app carries that public
certificate in its code (`src/server/supabase-ca.ts`, compared by a test with `db/certs/supabase-prod-ca-2021.crt`) and
verifies chain and host name for every host that is not local (`localhost`, `127.0.0.0/8`, `::1`, a Unix socket),
whatever `DATABASE_URL` says; a URL that asks for less, or hides its host, is refused (`src/server/db-connection.ts`). The certificate ends on 2031-04-26.

## Procedure

1. The user's confirmation, recorded below, before the project is created and again before the first deployment.
2. Create or link the project; apply "What is set up"; add the variables of the Preview scope.
3. Look at the list of files that will be uploaded: no `.env*`, no `tests/`, `docs/`, `db/`, `scripts/`, `.pglite/`,
   `test-results*`, `playwright-report*`.
4. Before uploading, build and check here. `pnpm build` reads `.env.local`, connects to nothing, and is the same code:
   `pnpm build && pnpm check:secrets --client`. It searches everything a browser can download (`.next/static`, the
   prerendered pages and their data, `public/`) for the values of `.env.local`, escaped and base64 forms included, and
   prints names and fingerprints only. Exit 0 is clean, 1 found, 2 something could not be searched: not clean either.
5. Deploy a preview (never `--prod`). Save the build log outside the repository and run `pnpm check:secrets <build log>`.
6. Without signing in to Vercel, open the preview's address: Vercel's sign-in page must appear, for a page and for
   `/health`.
7. Run the checks from inside the function, next section.
8. Sign in as the test administrator, look at the pages, sign out.
9. Fill in "Record", then take the preview down or at least remove the test administrator and `PREVIEW_CHECK_SECRET`.

## Checks from inside a function

`POST /api/preview/checks` with the header `Authorization: Bearer <PREVIEW_CHECK_SECRET>`. In this order it answers:

1. 404 unless `VERCEL_ENV` is exactly `preview` and the secret is set (32 characters or more), decided before anything
   else and for every method, so in production and on a workstation nothing shows that the route exists;
2. 401 without the secret;
3. 409 `VOTING_PRESENT` while any vote row exists or any election has voting open, by the rules of `db:reset:remote` and
   `test:pooler` (`src/server/preview/voting-rules.mjs`); 503 `DATABASE_CHECK_FAILED` with the redacted reason if that
   cannot be read, for example because the connection failed;
4. 200 with the result; `ok` says whether every pooler case passed.

It looks at no cookie and needs no `Origin`: the `Origin` rule protects a signed-in visitor's cookies, and a page
elsewhere does not have the secret. Vercel Authentication stands before it, so the call also needs a protection bypass
(header `x-vercel-protection-bypass`, "Protection Bypass for Automation", on every plan; revoke it afterwards). Pass both
secrets from files, not on the command line:

```sh
curl -sS -X POST --config <file outside the repository, mode 600, with the two header lines> https://<preview address>/api/preview/checks
```

The answer holds the five cases of `pnpm test:pooler` (name, ok, milliseconds, redacted error) and `hashing`: five
single hashes and four at once with the app's settings (wall and CPU milliseconds), `threadPool` (the variable, and how
many threads libuv really started: 6 if Vercel applies `UV_THREADPOOL_SIZE` in time) and `region`. Compare `cpuMs` with
the 74.1 ms of `docs/auth-hashing.md`; the first call after a deployment includes a cold start.

## Taking the preview down

1. Remove the test administrator from the database: `pnpm db:seed-admin:remote --remove --apply`.
2. Delete the preview deployment (or the project), and the variable `PREVIEW_CHECK_SECRET`.
3. Revoke the protection bypass, delete the local files that held it, the check secret and the test password.

Deleting a deployment does not touch the database: anything created through the preview is still there.

## The test administrator

One account, `preview-admin`, role ADMIN, in the shared Supabase database. It must be gone before a real election.

```sh
pnpm db:seed-admin:remote                                                  # read-only: what it would do
pnpm db:seed-admin:remote --apply --password-file <new file outside the project>
pnpm db:seed-admin:remote --remove                                         # read-only: lists what it made or changed
pnpm db:seed-admin:remote --remove --apply
```

The password is only in that file (mode 600). Making the account is refused while any vote exists or voting is open;
removing it never is. If data that stays names the account it is switched off instead of deleted. Accounts it made
stay: read the list that `--remove` prints.

## Record

Step 18, 2026-12-22. User's confirmation for the project, the secrets, the test administrator and the preview: same day.

- Project `pemira-next`, Hobby team noah-leadgeeks, functions in `dub1`, Node 24.x, no Git connection.
- Vercel Authentication on **all** deployments, production included. Step 35 has to open production for voters.
- Upload: 502 files (`src/`, `public/`, six configuration files); no env file, test, document or database file.
- Client files and build log checked for secrets: clean. Runtime log of the visit: clean, no 5xx.
- `ACCOUNT_CODE_PEPPER`: one variable with both scopes, so the same value in Preview and Production.
- Without a Vercel session five addresses, pages and API, answer with a redirect to Vercel's sign-in.
- `/api/preview/checks`: 401 without the secret; all five pooler cases ok with the default limits (60 queries in 58 ms,
  20,000 rows in 457 ms), region `dub1`.
- Hashing: single 85 ms wall and CPU (74.1 ms in `docs/auth-hashing.md`), four at two at once 335 ms; 6 pool threads.
- Test administrator `preview-admin`: signed in through a browser, seven admin pages opened. There is no election yet, so
  the pages that ask for one show "Pemilu tidak ditemukan".
- Protection bypass revoked and `PREVIEW_CHECK_SECRET` removed after the checks. **`preview-admin` still exists.**
- Rehearsal on a later preview, same day: [rehearsal-2026-12-22.md](rehearsal-2026-12-22.md). Its bypass is revoked too.
