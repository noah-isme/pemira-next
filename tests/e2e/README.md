# End-to-end suite

Playwright (Chromium) against a real stack. This is the regression gate for every later step.

```sh
pnpm test:e2e:next     # brings the stack up, runs tests/e2e/next/**, tears the stack down
```

Needs: docker, rsync, Node/pnpm, and a Playwright Chromium (`pnpm exec playwright install chromium` once).
Plan step 16 removed the older stack that ran the Go API; nothing here starts it.

## What runs

| Piece | How | Port |
|---|---|---|
| PostgreSQL 17 | a container on tmpfs, `db/migrations` through the runner, then the target seed `tests/contract/seed/target.ts` | 55437 |
| Supabase Storage stand-in | `support/supabase-stub.mjs` with `db/storage/buckets.json` (size limits, content types, signed URLs) | 18088 |
| Next.js | `rsync` snapshot of this tree -> `next build` -> `next start` on `http://127.0.0.1` | 3107 |

Snapshotting means the suite tests one consistent copy even while the tree is being edited. A tree that does not
build fails the run in global setup. The environment knobs and the work dir are described at the top of
`support/stack-next.ts`. The stack raises the sign-in limits (`AUTH_*`): the suite signs in from one address.

`Secure` cookies work on `http://127.0.0.1` in Chromium and in Playwright's request contexts
(`next/51-sessions.spec.ts` asserts it). A request context sends no `Origin`; pass `ORIGIN` of `support/helpers.ts` on
every non-GET request.

Manual stack control (for iterating on a spec):

```sh
pnpm exec tsx tests/e2e/support/stack-next.ts up       # or down, status
```

The specs share one seeded database and run serially in file order; `90` runs after the others because it changes
elections (`21` starts its own browser, so Playwright runs it after `90`).

Helpers: `support/helpers.ts` (UI logins, in-app navigation, API login, PNG fixture, SQL through `docker exec psql`),
`support/camera.ts` (camera stub, whose picture moves a little between frames as in a hand; `showToCamera` changes the picture at run time), `support/xlsx.ts` (minimal XLSX reader). Selectors are URL- and text-based.

Every spec is under `tests/e2e/next/` and runs; there is no `test.fixme`. A spec must pass from the step it joined on.
Until the step that ports a dependency it **seeds that dependency directly** (SQL into the target schema, or an object
into the storage stand-in), never in `db/`.

## e2e spec: green from step N, seeds directly: ... (plan step 13)

| e2e spec (case) | Green in Next mode from step | Seeds directly until the producing step is ported | Assertion changes in that step |
|---|---|---|---|
| `next/00-stack.spec.ts` (stack smoke: no Go proxy, target schema, browser upload to a signed URL) | 11 (now) | nothing | step 13: `/api/v1/elections/current` stays 404 until step 20 ports it; step 20: it is served natively (200, public short cache), the unported-route probe moves to `/api/v1/elections/1/qr-codes` (never ported, DEV-C3), and the public candidate list carries no vote number; step 34: every unknown `/api/v1` path answers the JSON not-found envelope |
| `next/50-guards.spec.ts` (all cases) | 16 (now) | the activated accounts of the target seed (step 17/29 produce accounts by activation) | done: a voter who signs in at `/admin/login` is told so and signed out; no `localStorage['adminAuth']`; redirects happen at the HTTP level (`proxy.ts`) |
| `next/51-sessions.spec.ts` (new in step 16) | 16 (now) | nothing; expiry is simulated by replacing the access cookie with an expired one signed with the stack's local key | - |
| `next/52-account-codes.spec.ts` (new in step 17: issue, activate by link, reset by typed code; no code in a request URL) | 17, with the voter detail endpoint of step 26 | an unactivated account for voter 5, removed afterwards; URLs are read from the server's request log (`support/request-log.mjs`) | - |
| `next/53-activation-codes.spec.ts` (new in step 29: the count before issuing, issue a batch, cards, CSV, activate by link, revoke; no code in a request URL) | 29 (now) | unactivated accounts for voters 5 and 7, removed afterwards | - |
| `next/10-voter-online-vote.spec.ts` (wrong password; vote with a drawn signature; reload shows the recorded vote and no ballot, and after signing no second signature; second ballot 409) | 22 (now) | voter `2000000001` activated (target seed); the open election 1 with published candidates 1 and 2 (target seed; public reads ported in step 20) | done: the vote is asserted through `voter_status.has_voted` and turnout +1, never a voter-to-ballot link; the signature through its private-bucket path (`digital_signature_path`), read with the service key; the second ballot sends a new `Idempotency-Key`; after signing, a visit and a reload show the time and method again, and no code |
| `next/11-public-candidates.spec.ts` (list, detail and landing preview of a non-default active election; one without candidates) | 34 (now) | elections 1, 2 and 6 of the target seed; the spec sets `active_election_id` and restores 1 | - |
| `next/12-complete-ballots.spec.ts` (twelve candidates on `/kandidat`, the online ballot and the station ballot) | 34 (now) | ten more published candidates in election 1 and a check-in of voter 2, removed afterwards; no vote is cast | - |
| `next/13-ballot-back.spec.ts` (sign-out from an unanswered ballot, then Back: online and at a station; starts its own full Chromium with the back/forward cache on, and proves that it is) | 34 (now) | a check-in of voter 2, removed afterwards; no vote is cast | - |
| `next/14-two-tabs.spec.ts` (two tabs, two voters: a ballot sent from the first voter's page after the second signed in is recorded for nobody, online and at a station; a vote whose answer was lost is not denied) | 34 (now) | check-ins of voters 2 and 3 and one vote of voter 2, removed afterwards | - |
| `next/30-admin-candidates.spec.ts` (create, edit, publish and unpublish, profile and gallery media, byte-identical download, delete, refusals after voting opened; 401/403) | 25 (now) | admin account and election 1 (target seed): the spec puts election 1 before its voting window, opens it for the refusals and restores it | done: no candidate QR assertion (`candidate_qr_codes` does not exist, Q6); files are read back from the media bucket; the pages have no unpublish control, so "Simpan Draft" is the page path and the unpublish endpoint is called directly |
| `next/90-admin-election-phase.spec.ts` (open refused when open; switch, open, switch back; close) | 24 and 16 (now) | a CAMPAIGN election inside its voting window: the spec updates election 2 of the target seed itself | the `fixme` "Tutup Voting Sekarang" passes (status mapping fixed in step 24) and voting is closed from the page; the close case also checks the election is sealed (step 23) |
| `next/40-admin-dpt-import-export.spec.ts` (add a voter, XLSX export, 401/403; import API refusals and a valid import; the wizard: import -> issue codes -> activate -> sign in -> vote, a file with errors, `IMPORT_BUSY`, a 10 MB file) | 26, 28 and 30 (now) | `voter_status.digital_signature_path` of voter 1 for the export; a voter of election 2 whose data an import overwrites. Its voters have NIMs `299...` and are removed after each test, with the ballot | done: the export has no images, the signature column is Ya/Tidak; an added or imported voter has an unactivated account and an identity row; signed upload, preview, commit with the content hash, no multipart; a bad `cohort_year` refuses its row, not the file; the 10 MB upload is checked against the server's request log |
| `next/20-tps-checkin-and-vote.spec.ts` (station visits with two browser contexts, voter phone and operator panel: voter scan and approval; operator scan of the QR on the voter's screen; rejection and operator cancel; a day-of code; a lost cast response; scans that check nobody in; closing while approved) | 33 (now) | a candidate with a recognisable id, to look for in the operator's traffic; an unactivated account for voter 5. Election 1 is put back to the seed afterwards, which removes its seal | done: an operator scan is APPROVED at once; the vote is asserted through `has_voted` and turnout +1 only; `scan-qr` is reached through the panel, with `tpsId` |
| `next/21-tps-camera-policy.spec.ts` (Permissions-Policy per page, with Chromium's fake device instead of the stub) | 33 (now) | nothing | - |
