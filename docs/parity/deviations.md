# Deviation register (Next.js vs the Go API)

Owner: see `README.md` (runbook and register owner). Rewritten in plan step 13 for the approved revision of
`.plans/nextjs-rewrite.md` (Go retired as a parity oracle only; accounts created by the import; TPS on the
voter's own phone; per-candidate numbers only after sealing and through the publication function). Step numbers
below are the steps of that revision. Every later step that makes Next.js differ from Go on purpose adds or
narrows its row here **in the same change**, with its own test.

Every place where Next.js is *meant* to answer differently from the frozen Go goldens is listed below. The
contract comparer (`tests/contract/run.ts compare`, logic in `tests/contract/lib/compare.ts`) reads the table
between the markers and skips exactly those entries and nothing else:

- **Scope `endpoint`**: `Method` + `Target` (route template spelled as in `endpoint-matrix.md`, no trailing slash).
  Every scenario step on that route is governed by the row.
- **Scope `step`**: `Target` is one scenario step id from `tests/contract/scenario/steps.ts`, for a deviation that
  shows only in one situation of an otherwise identical endpoint. A step row also covers a step that has no golden
  because Go answered 5xx (broken in Go, `BIW-*`). A step row wins over an endpoint row.
- **Scope `table`**: `Target` is `table` or `table.column` of the table snapshot. `table.column` drops that column
  from the comparison; `table` with `skip` drops the table; `tally(cols)` compares per-group row counts instead of
  rows. Columns that exist on one side only (dropped, renamed or added by the target schema) are never compared
  and need no row: the comparer limits every table to the columns common to both schemas
  (`oneSidedColumns`), and `docs/parity/schema-target-diff.md` accounts for each of them. A golden table that the
  target schema does not have at all is a difference unless a `table` row skips it.
- **Scope `page`**: page-level (not an API contract); informational, ignored by the comparer.
- **Compare**: `skip` = not compared (covered by the step's own test instead); `status` = status code compared,
  body not; `tally(...)` = tables only; `minus(a,b;c)` = status, content type and body compared, except that the
  top-level body fields before the `;` must be absent in Next and the value of those after it is not compared.
- **From step**: the plan step from which Next.js differs. `compare --step N` activates exactly the rows with
  From step <= N; without `--step` every row is active.
- **New endpoints** (no Go equivalent) are listed for completeness; they have no golden, so the comparer reports
  them as unused rows, which is not an error.

<!-- deviations:begin -->
| ID | Scope | Method | Target | Compare | From step | Summary |
|---|---|---|---|---|---|---|
| DEV-T1 | table | - | `vote_stats` | skip | 10 | C4: the counter table that linked voter and vote does not exist; tallies come from `votes` through the publication function. |
| DEV-T2 | table | - | `vote_tokens` | skip | 10 | C4: the receipt table does not exist; the receipt code is shown once and never stored (receipt decision). |
| DEV-T3 | table | - | `tps_ballot_scans` | skip | 10 | C5: no printed ballot QR; a table pairing voter and ballot must not exist. |
| DEV-T4 | table | - | `candidate_qr_codes` | skip | 10 | C5: candidate QR codes are not ported. |
| DEV-T5 | table | - | `user_accounts.password_hash` | skip | 13 | scrypt with encoded parameters (`$scrypt$ln=..`, src/server/auth/password.ts) from the target seed on; Go stores bcrypt. |
| DEV-T6 | table | - | `votes` | tally(election_id,candidate_id,channel,tps_id) | 13 | C3 and secrecy: uuid ids, ballot ids `bl_`/`sl_` unrelated to the voter side, `cast_at` the UTC+7 day only (constant after sealing), random row order after sealing; only the tally is compared. |
| DEV-P1 | step | - | `tps-panel.checkin.approve.broken` | skip | 16 | Go never registered the route (chi 404, plain text). From step 16 the path is Next's (unknown until step 31 makes approve real); step 31's own tests define the answer. |
| DEV-P2 | step | - | `tps-panel.checkin.reject.broken` | skip | 16 | As DEV-P1 (reject). |
| DEV-P3 | step | - | `admin.voters.get.broken` | status | 16 | `GET /admin/voters/{voterID}` is chi 404 in Go; Next answers 404 too, with the JSON envelope from step 34 (unknown `/api/v1` paths). Status compared. |
| DEV-R1 | step | - | `auth.me.panitia.deactivated` | skip | 14 | Revocation (fix f): `requireAuth` checks in one query that the account is active and the session unrevoked; Go never checks `is_active`. |
| DEV-R2 | step | - | `admin.elections.list.panitia.deactivated` | skip | 14 | As DEV-R1. |
| DEV-S1 | endpoint | POST | `/auth/login` | minus(access_token,refresh_token,token_type;expires_in) | 15 | Cookie sessions: the body is `{expires_in, user}`; tokens only in httpOnly cookies, 15 min access token with a session id (`expires_in` 900, Go 86400). Everything else of the answer is compared. Not visible in the goldens: an account without a password is refused before any hashing with the same 401 as a wrong password; throttled (429, 503). |
| DEV-S2 | endpoint | POST | `/auth/logout` | status | 15 | Logout revokes the presented session and clears the cookies; needs no body (Go: 422 without `refresh_token`). The scenario's answers are equal, bodies included (step 15's golden test). |
| DEV-S3 | endpoint | POST | `/auth/refresh` | skip | 15 | Refresh works (token from the cookie, rotation under a row lock, 10 s grace, replay after the window revokes all sessions; body `{expires_in}`); Go's can never match (defect 2). Not in the scenario; own test `tests/integration/server/sessions.test.ts`. |
| DEV-S7 | endpoint | GET | `/auth/refresh` | skip | 15 | New: rotates and redirects (303) to the same-origin path in `next`, 400 `INVALID_REDIRECT` for anything else; without a usable session clears the cookies and redirects to the sign-in page. No Go equivalent. |
| DEV-S4 | step | - | `auth.me.studentA.after-logout` | skip | 15 | After logout the old access token is rejected (session id check); Go honours it until expiry. |
| DEV-S5 | table | - | `user_sessions` | skip | 15 | Refresh token digests (SHA-256) instead of bcrypt; rotation adds and revokes rows Go never writes. |
| DEV-S8 | page | - | `X-Expected-Account` | skip | 16 | Every request with a session names the account its page was opened by. 409 `ACCOUNT_MISMATCH` when the session is another account's, or when a write (any method but GET and HEAD) names none; Go has no such check, and there a page could act for whoever signed in over it in another tab. In `requireAuth`, so for every route with a session; `POST /auth/{login,refresh,logout,set-password}` have none, and signing out ends whatever session the browser holds. The contract runner sends the header, so the answers stay comparable. Own test `tests/integration/server/page-account.test.ts`. |
| DEV-S6 | page | - | `single session per browser` | skip | 16 | One signed-in account per browser (Q8) instead of separate voter (sessionStorage) and admin (localStorage) sessions. |
| DEV-A1 | endpoint | POST | `/auth/register/student` | skip | 15 | Not ported: accounts are created by the import (user decision); `/register` explains activation. Recorded in `not-ported.md` (step 34). |
| DEV-A2 | endpoint | POST | `/auth/register/lecturer-staff` | skip | 15 | As DEV-A1. |
| DEV-A14 | step | - | `auth.login.newStudent` | skip | 15 | Consequence of DEV-A1: the account the scenario registers does not exist, so its sign-in is 401. |
| DEV-A15 | step | - | `auth.me.newStudent` | skip | 15 | As DEV-A14 (no session). |
| DEV-A17 | step | - | `admin.users.list` | status | 27 | Consequence of DEV-A1 and DEV-A3: the self-registered accounts are not in the list. The seeded accounts' rows are compared field for field by `admin-tps-users-golden.test.ts`. |
| DEV-A3 | table | - | `user_accounts` | skip | 15 | Consequence of DEV-A1 and of `enrolVoter` (step 26): the scenario's three self-registered accounts do not exist, and every voter added by the admin form gets an unactivated account. User CRUD responses are compared per endpoint. |
| DEV-A4 | table | - | `voters` | skip | 15 | As DEV-A3: the self-registered voters do not exist; a voter delete after voting opened is refused (DEV-V8). |
| DEV-A5 | table | - | `students` | skip | 15 | As DEV-A3 (identity rows of registrations; `enrolVoter` writes one for every added voter). |
| DEV-A6 | table | - | `lecturers` | skip | 15 | As DEV-A5. |
| DEV-A7 | table | - | `staff_members` | skip | 15 | As DEV-A5. |
| DEV-A8 | table | - | `election_voters` | skip | 15 | As DEV-A3, and C14: status VOTED/BLOCKED do not exist (`has_voted`, `is_eligible` say it). |
| DEV-A9 | endpoint | POST | `/auth/reset-password` | skip | 17 | Fix (a): a NIM alone never resets a password. Replaced by `POST /auth/set-password` with a committee-issued single-use code; this route is not ported. |
| DEV-A10 | endpoint | POST | `/auth/set-password` | skip | 17 | New: identifier + activation or reset code + new password; keyed digest lookup, throttled; revokes sessions. No Go equivalent. |
| DEV-A11 | endpoint | POST | `/admin/voters/{voterID}/reset-code` | skip | 17 | New (ADMIN, SUPER_ADMIN): issues one reset code, shown once. No Go equivalent. |
| DEV-A12 | endpoint | POST | `/admin/elections/{electionID}/voters/activation-codes` | skip | 29 | New: bulk activation codes for unactivated voters without a live code, returned once. No Go equivalent. |
| DEV-A13 | endpoint | POST | `/admin/elections/{electionID}/voters/activation-codes/revoke` | skip | 29 | New: revokes a batch or a filter after a confirmed count. No Go equivalent. |
| DEV-A16 | endpoint | GET | `/admin/elections/{electionID}/voters/activation-codes` | skip | 29 | New: the issuance batches with id, time, admin, count and live codes; never a code. No Go equivalent. |
| DEV-C1 | endpoint | GET | `/elections/{electionID}/candidates` | skip | 20 | Secrecy: no per-candidate numbers (`stats`) unless the election is sealed, and then only from the publication function (step 23). Enforced by the route sweep. |
| DEV-C2 | endpoint | GET | `/elections/{electionID}/candidates/{candidateID}` | skip | 20 | As DEV-C1. |
| DEV-C3 | endpoint | GET | `/elections/{electionID}/qr-codes` | skip | 20 | Not ported: candidate QR codes belong to the printed ballot, which is removed (C5, Q6); the Go body also carries per-candidate `stats`. |
| DEV-V1 | endpoint | GET | `/voters/{voterID}/tps/qr` | skip | 22 | One voter QR format shared with the operator scanner, short-lived and rotating (step 19); Go's `vqr_` token is not accepted by Go's own scanner. |
| DEV-V2 | endpoint | POST | `/voting/online/cast` | status | 22 | Idempotency key, `votingHasEnded` evaluated inside the cast transaction under FOR KEY SHARE, an online cast cancels an open check-in; same status in the scenario (election 1 is mid-window). |
| DEV-V3 | step | - | `voting.online.cast.blacklisted` | skip | 22 | Blacklisting deactivates the account and revokes its sessions (DEV-V7), so the old token is rejected; Go answers 200 and the voter votes again. |
| DEV-V4 | endpoint | POST | `/voting/online/signature` | status | 22 | Signature downscaled in the browser, capped at 50 KB, stored by path in a private bucket (C7, defect 6); status compared. |
| DEV-V5 | endpoint | GET | `/voting/receipt` | skip | 22 | Real: time and method of the recorded vote, and `signed` (whether `voter_status` holds a signature, so a voter who has signed is not asked again), and `pending` (a cast of the voter is being decided at this moment, so "no vote" is not an answer yet: ask again); nothing about the choice, no receipt code (receipt decision). A stub in Go, never golden. Own test `tests/integration/server/voting.test.ts`. |
| DEV-V6 | table | - | `voter_tps_qr` | skip | 22 | Voter QR secret and rotation per step 19 (`secret` replaces `qr_token`/`is_active`). |
| DEV-V7 | endpoint | POST | `/admin/elections/{electionID}/voters/{voterID}/blacklist` | skip | 26 | Fix (c): blacklisting a voter who has voted blocks the account and leaves the ballot counted and `has_voted` true; Go deletes the vote. |
| DEV-V8 | endpoint | DELETE | `/admin/elections/{electionID}/voters/{voterID}` | skip | 26 | Deleting a voter is refused once voting has opened or the voter has voted (election 1 is open in the scenario); blocking is the tool then. |
| DEV-V9 | endpoint | POST | `/admin/elections/{electionID}/voters/{voterID}/unblacklist` | status | 26 | Unblacklisting restores eligibility and the account; a voter who voted stays voted (consequence of DEV-V7). Status compared. |
| DEV-V10 | step | - | `admin.dpt.list.e1.after` | skip | 26 | Consequence of DEV-V7 and DEV-V8 on the voter list (voter 6 stays voted, the deleted voter is still listed). |
| DEV-V11 | step | - | `auth.me.studentC.after-blacklist` | skip | 26 | Blacklisting deactivates the account, so its token stops working on the next request. |
| DEV-V12 | table | - | `voter_status` | skip | 22 | Secrecy and fix (c): idempotency key hash instead of the vote token hash, signature path, blacklist no longer resets `has_voted`; a not-voted row never carries a method or station (C15). |
| DEV-V13 | endpoint | GET | `/admin/elections/{electionID}/voters/export` | skip | 26 | Roll XLSX without images (signed yes/no column, Q5), streamed; signatures are separate per-station or per-faculty sheets of at most 200 voters. |
| DEV-M1 | endpoint | POST | `/admin/elections/{electionID}/actions/close-voting` | skip | 23 | Close takes the exclusive election lock first, expires every open check-in, then seals, in one transaction; `data.seal` carries the result (`SEALED` with `sealed_at`, or `FAILED` with `code` and `message`: voting stays closed, the votes are untouched). A second close answers 409 `ELECTION_SEALED`. Own tests `tests/integration/server/admin-elections.test.ts`, `sealing.test.ts`. |
| DEV-M2 | endpoint | POST | `/admin/elections/{electionID}/actions/archive` | skip | 23 | Archive refuses an unsealed election with 409 `ELECTION_NOT_SEALED`. |
| DEV-M3 | endpoint | POST | `/admin/elections/{electionID}/actions/seal` | skip | 23 | New admin seal action: any time after voting has ended, the 60-minute grace included; repeating it answers the same. 409 `ELECTION_NOT_ENDED`, 409 `SEAL_FAILED` with the failed assertion. No Go equivalent. |
| DEV-M16 | step | - | `admin.elections.open.archived` | skip | 23 | Consequence of DEV-M2: an archived election is sealed, so opening it answers 409 `ELECTION_SEALED` (Go: 400). |
| DEV-M17 | endpoint | GET | `/admin/elections/{electionID}/seal` | skip | 23 | New: state of the seal, when it will run by itself, and the admin alert (failed assertion, or published groups missing). Never seals. No Go equivalent. |
| DEV-M18 | endpoint | GET | `/elections/{electionID}/results` | skip | 23 | New, public: the published results of a sealed election, from the publication function only (overall, whole stored groups, channels when no group mixes them); before that `state` is `NOT_AVAILABLE` or `FINALISING`. The first read after an admin close or after the grace period seals. No Go equivalent (`/hasil` was a mock-up). |
| DEV-M19 | endpoint | GET | `/api/cron/daily` | skip | 23 | New, outside `/api/v1`: the daily backstop (due seals, `VACUUM votes`, abandoned uploads, one audit row `cron.daily` per run), for `Authorization: Bearer CRON_SECRET` only. No Go equivalent. |
| DEV-M4 | endpoint | GET | `/admin/elections` | status | 24 | `tps_require_ballot_qr` removed from the API (C5, no printed ballot QR). |
| DEV-M5 | endpoint | POST | `/admin/elections` | minus(tps_require_ballot_qr;) | 24 | As DEV-M4. A duplicate code or slug answers 409 (Go: 500). |
| DEV-M6 | endpoint | GET | `/admin/elections/{electionID}/settings` | status | 24 | As DEV-M4 (`require_ballot_qr` in the TPS settings). |
| DEV-M7 | endpoint | GET | `/admin/elections/{electionID}/settings/mode` | status | 24 | As DEV-M6. |
| DEV-M8 | endpoint | PUT | `/admin/elections/{electionID}/settings/mode` | status | 24 | As DEV-M6. |
| DEV-M9 | table | - | `branding_files` | skip | 24 | Consequence of BIW-3: Go never stored an uploaded logo on the baseline schema; Next stores it in Storage with a path row. |
| DEV-M10 | endpoint | GET | `/admin/elections/{electionID}` | minus(;status) | 24 | `status` is the stored status; Go puts the current phase there ("VOTING" for an open election, which the settings page shows as campaign). Same in `election` of GET settings. Own test `tests/integration/server/admin-elections.test.ts`. |
| DEV-M11 | step | - | `admin.branding.get.after-upload` | status | 24 | Consequence of BIW-3: the upload succeeded, so the slot holds the logo id and `updated_by`. |
| DEV-M12 | step | - | `admin.branding.logo.get.primary` | skip | 24 | Consequence of BIW-3: 302 to the stored logo (Go: 404, nothing was stored). |
| DEV-M13 | page | - | `close-voting` schedule | skip | 24 | Close sets `admin_closed_at` and keeps a scheduled `voting_end_at` (Go overwrites it with now; without a schedule Next stores now too); the voting window of an admin-closed election is not reported as `current_phase`. Open, close and archive write audit rows; open and close on a sealed election answer 409 `ELECTION_SEALED`. |
| DEV-M14 | step | - | `admin.elections.summary.e1` | status | 24 | Consequence of DEV-A1 and of the votes cast earlier in the scenario: head counts and turnout differ (three self-registered voters do not exist). |
| DEV-M15 | step | - | `admin.elections.summary.e1.final` | status | 24 | As DEV-M14. |
| DEV-K1 | endpoint | GET | `/admin/elections/{electionID}/candidates` | skip | 25 | Secrecy: `stats` only from the publication function, once the results of a sealed election are published (none in the scenario's elections). |
| DEV-K2 | endpoint | GET | `/admin/elections/{electionID}/candidates/{candidateID}` | skip | 25 | As DEV-K1. |
| DEV-K3 | endpoint | POST | `/admin/elections/{electionID}/candidates` | skip | 25 | As DEV-K1 (the response embeds `stats`). |
| DEV-K4 | endpoint | PUT | `/admin/elections/{electionID}/candidates/{candidateID}` | skip | 25 | As DEV-K1. |
| DEV-K5 | endpoint | POST | `/admin/elections/{electionID}/candidates/{candidateID}/publish` | skip | 25 | As DEV-K1. |
| DEV-K6 | endpoint | POST | `/admin/elections/{electionID}/candidates/{candidateID}/qr/generate` | skip | 25 | Not ported: candidate QR generation is removed with the printed ballot (Q6). |
| DEV-K7 | endpoint | DELETE | `/admin/elections/{electionID}/candidates/{candidateID}` | skip | 25 | Deleting a candidate is refused once the election's voting has opened (election 1 is open in the scenario). |
| DEV-K8 | table | - | `candidates` | skip | 25 | Consequence of DEV-K7 (the candidate the scenario deletes stays). |
| DEV-K9 | endpoint | POST | `/admin/elections/{electionID}/candidates/{candidateID}/unpublish` | skip | 25 | Refused with 409 `CANDIDATE_LOCKED` once voting has opened, as are DELETE (DEV-K7) and a PUT that moves an APPROVED candidate to another status, or a PUBLISHED one to anything but APPROVED. Not in the scenario; own test `tests/integration/server/admin-candidates.test.ts`. |
| DEV-K11 | step | - | `admin.candidates.media.profile.delete` | skip | 25 | The profile photo is a `candidate_media` row that `photo_media_id` points to (C6), so it can be removed (204); Go only wrote `photo_url`, so its delete answered 404. Responses also carry `photo_media_id` (under DEV-K1..K5); the photo is not listed in `media_files`, as in Go. |
| DEV-K12 | endpoint | GET | `/admin/candidates/{candidateID}/media/profile` | skip | 25 | The photo is read from the media bucket by its stored path, with its stored type (Go fetched `photo_url`, any URL, and labelled it `image/jpeg`). Uploading to a missing or deleted candidate answers 404 (Go: 200 for a profile photo). Not in the scenario; own test as DEV-K9. |
| DEV-K13 | table | - | `candidate_media.storage_path` | skip | 25 | Every candidate file is in the media bucket (C6); Go kept gallery files in `data` with no path. |
| DEV-O1 | endpoint | GET | `/admin/monitoring/live-count/{electionID}` | skip | 27 | Turnout only: `candidate_votes` holds the overall numbers of the publication function and is `{}` until they are published, `results_state` (new) says why; the read seals an election that is due, `total_votes` and each station's `total_votes` count voters who voted (`voter_status`), activity times come from voter-side tables; `votes` is not read. Own test `tests/integration/contract/admin-tps-users-golden.test.ts`. |
| DEV-O2 | endpoint | GET | `/admin/tps` | skip | 27 | Go's dynamic-SQL placeholder bug past nine arguments (`internal/tps/repository_postgres.go:120-121`) is not reproduced. |
| DEV-O3 | endpoint | GET | `/admin/tps/{tpsID}/qr` | skip | 27 | Station QR per step 19 (`tps_qr.secret`, rotation that invalidates the old code at once). |
| DEV-O4 | endpoint | POST | `/admin/tps/{tpsID}/qr/rotate` | skip | 27 | As DEV-O3. |
| DEV-O5 | endpoint | GET | `/admin/tps/{tpsID}/qr/print` | skip | 27 | As DEV-O3. |
| DEV-O6 | endpoint | DELETE | `/admin/tps/{tpsID}` | skip | 27 | Deleting a station is refused once the election's voting has opened or any check-in or vote refers to it (the scenario's station is in the open election 1). |
| DEV-O7 | table | - | `tps` | skip | 27 | Consequence of DEV-O6 (the station the scenario deletes stays). |
| DEV-O8 | step | - | `admin.tps.update` | status | 27 | Go answers `has_active_qr: true` for a station without a QR (the subquery's `id` resolves to `tps_qr.id`); Next answers the truth. |
| DEV-O9 | endpoint | GET | `/admin/elections/{electionID}/tps/{tpsID}/activity` | status | 27 | No pre-allocation of voters to stations (docs/tps-flow.md 5.3): the station's voters are those who checked in or voted there; times from `tps_checkins`; `checkins_today` is the UTC+7 day. `/allocation` follows the same rule and equals the golden for the same check-ins (but see DEV-O11). |
| DEV-O10 | step | - | `admin.tps.create.duplicate-code` | skip | 27 | A duplicate station code answers 409 `TPS_CODE_DUPLICATE` (Go: 500, BIW-4). |
| DEV-O11 | step | - | `admin.tps.allocation.tps1` | status | 31 | Consequence of DEV-O9 and DEV-V7: a voter checked in at the station by hand and blacklisted afterwards still counts as having been there; Go's blacklist cleared the station from `voter_status`. For the same check-ins without a blacklist the body equals the golden (`admin-tps-users-golden.test.ts`); in the full scenario `full-golden.test.ts` checks it. |
| DEV-O12 | table | - | `tps_qr` | skip | 27 | Consequence of DEV-O6: the station the scenario deletes stays, and its rotated QR with it. |
| DEV-U1 | page | - | `admin users: voter accounts` | skip | 27 | Credentials of voters come from single-use codes: `POST /admin/users` with a voter role or `voter_id` answers 400, and `POST /admin/users/{userID}/reset-password` on a voter account answers 409 `VOTER_ACCOUNT` (Go sets the password). Not in the scenario. |
| DEV-U2 | page | - | `admin users: sessions` | skip | 27 | A password reset or deactivation revokes the account's sessions (the acting admin keeps the current one); Go leaves them. |
| DEV-I1 | endpoint | POST | `/admin/elections/{electionID}/voters/import` | skip | 28 | Import transport: preview then commit of an object uploaded straight to the private import bucket (`{path}`, content hash), never multipart; 10 MB cap; writes through `enrolVoter`. |
| DEV-I2 | endpoint | POST | `/admin/elections/{electionID}/voters/import/upload-url` | skip | 28 | New: signed upload URL scoped to one random path. No Go equivalent. |
| DEV-I3 | endpoint | POST | `/admin/elections/{electionID}/voters/import/preview` | skip | 28 | New: validation and preview, writes nothing. No Go equivalent. |
| DEV-I4 | endpoint | POST | `/admin/elections/{electionID}/voters/import/commit` | skip | 28 | New: commit with the preview's content hash, one transaction under the roll advisory lock. No Go equivalent. |
| DEV-I5 | endpoint | GET | `/admin/elections/{electionID}/voters/import/template` | skip | 28 | New: the CSV template (header row). No Go equivalent. |
| DEV-X1 | endpoint | GET | `/admin/elections/{electionID}/tps/{tpsID}/dashboard` | skip | 31 | Panel dashboard on real check-in states; "last activity" from voter-side times, never `MAX(votes.cast_at)`. |
| DEV-X2 | endpoint | POST | `/admin/elections/{electionID}/tps/{tpsID}/checkin/scan` | skip | 31 | One voter QR format (step 19); an operator scan creates an APPROVED check-in; states PENDING, APPROVED, REJECTED, EXPIRED, CANCELLED, USED; throttled. |
| DEV-X3 | endpoint | POST | `/admin/elections/{electionID}/tps/{tpsID}/checkin/manual` | skip | 31 | As DEV-X2 (manual NIM entry). |
| DEV-X4 | endpoint | GET | `/admin/elections/{electionID}/tps/{tpsID}/checkins` | skip | 31 | Check-in states of the step 19 machine; a stale check-in is listed as EXPIRED, derived on read (the list writes nothing). |
| DEV-X5 | endpoint | POST | `/admin/elections/{electionID}/tps/{tpsID}/checkins/{checkinID}/approve` | skip | 31 | Real approve (unregistered in Go); second operator gets 409. |
| DEV-X6 | endpoint | POST | `/admin/elections/{electionID}/tps/{tpsID}/checkins/{checkinID}/reject` | skip | 31 | Real reject (unregistered in Go). |
| DEV-X7 | endpoint | POST | `/voting/tps/cast` | skip | 31 | Real station cast through the step 22 engine; the APPROVED check-in becomes USED in the vote's transaction. Not in the scenario (mock in Go's frontend). |
| DEV-X8 | endpoint | POST | `/voting/tps/ballots/cast-from-qr` | skip | 31 | Not ported: no printed ballot QR (C5). |
| DEV-X9 | endpoint | POST | `/tps/{tpsID}/checkins/{checkinID}/scan-candidate` | skip | 31 | Not ported: the operator never scans or sees a ballot. |
| DEV-X10 | table | - | `tps_checkins` | skip | 31 | Check-in state machine of step 19 (`used_at`, `ended_at`, `cancelled_by`, `source`), C15 one-open-check-in index. |
| DEV-D1 | page | - | `/tps-panel/*` | skip | 8 | Fix (d): pages require a signed-in TPS_OPERATOR, ADMIN or SUPER_ADMIN (client guard step 8, `proxy.ts` step 16). |
| DEV-D2 | page | - | `/admin/*` for TPS_OPERATOR | skip | 16 | Operators reach only `/tps-panel/*` and `/admin/tps/panel` (Q8). |
| DEV-D3 | page | - | `/register` | skip | 16 | Becomes a page that explains activation by code (no self-registration). |
| DEV-D4 | page | - | `/demo` | skip | 34 | Removed: it listed invented accounts, passwords and one-time codes. Shows the landing page, as any unknown URL. |
| DEV-D5 | page | - | controls without a function | skip | 34 | Removed from the admin, voter and footer views; listed in `not-ported.md`. "Arsipkan" of a candidate is saved now. |
| DEV-D6 | page | - | `/voting` after the vote | skip | 34 | No "Token Bukti": the SPA invented a random one in the browser, and the cast answer carries no code. The page says when and how the vote was recorded; once signed, every later visit shows that and no signature step. |
| DEV-D7 | page | - | `/kandidat`, `/kandidat/detail/{id}`, `/dashboard/kandidat*`, landing preview | skip | 34 | Candidates of the active election (`GET /elections/current`), as `/hasil` and `/jadwal` do; the SPA asked for a fixed election id. Says so when there is no active election or no candidate; a candidate of another election is not found. |
| DEV-D8 | page | - | values the SPA made up | skip | 34 | Not shown any more: `<nim>@uniwa.ac.id` for a voter without an email, the unit "Staff UNIWA", the last change as voting time, a countdown to 2026-01-01 and another election's schedule when none is set, "Kampanye" and 2026 on `/kandidat`. |
| DEV-D9 | page | - | help, FAQ and flow texts | skip | 34 | Describe accounts from the import with activation codes, voting on the voter's own phone and results after sealing, not self-registration and printed ballots (`src/data/votingGuide.ts`). |
| DEV-D10 | page | - | every list of public candidates, both ballots | skip | 34 | Complete or an error: the SPA asked without `limit` and showed the first 10 candidates only, on the ballot too. The client asks for up to 500 in one answer and refuses one that holds fewer than its `total_items` (`src/services/publicCandidates.ts`); pages are never put together, as they can be from different moments. The endpoint keeps its default of 10 and reads total and page in one statement. |
| DEV-D11 | page | - | voting, station visit, `/dashboard`, `/dashboard/profil` after a cast without an answer | skip | 34 | "Not voted" is not said while the vote may still be recorded; the pages ask until the server is certain and keep the idempotency key that long (docs/tps-flow.md 9.1). What the tab keeps carries the account id, so the next voter on a shared device sees and settles none of it; a page restored by "Back" is hidden and loaded anew. |
| DEV-D12 | page | - | years in titles, texts and the footer | skip | 34 | The year of the active election, the current year without one (footer: always the current year); the SPA had 2025 and 2024 written into the pages. |
| BIW-1 | step | - | `tps-panel.stats-timeline` | skip | 31 | Broken in Go: 500 (`hour` scanned from text into `time.Time`). Decision: fix in Next.js, hourly series from voter-side times; own test in step 31. |
| BIW-2 | step | - | `admin.elections.create.no-mode` | skip | 24 | Broken in Go: 500 (CHECK `chk_election_mode_enabled` surfaces as INTERNAL_ERROR). Decision: 422 VALIDATION_ERROR; own test in step 24. |
| BIW-3 | step | - | `admin.branding.logo.upload.primary` | skip | 24 | Broken in Go on the baseline schema: 500 (the INSERT omits the NOT NULL `data` column). Decision: logos in Storage only (C6), stored by path; own test in step 24. |
| BIW-4 | step | - | `admin.tps.create.duplicate-code` | skip | 27 | Broken in Go: 500 (unique violation on the station code). Decision: 409 conflict; own test in step 27. |
| BIW-5 | step | - | `voting.online.cast.after-unblacklist` | skip | 22 | Broken in Go: 500 (the leftover `vote_tokens` row). Decision: the ballot is never removed by a blacklist (DEV-V7), so the answer is 409 ALREADY_VOTED; own test in step 22. |
| DEV-E1 | endpoint | POST | `/admin/elections/{electionID}/actions/open-voting` | status | 24 | Status write contract (step 10, C17): opening voting clears `admin_closed_at` in the same UPDATE (Go's `SetVotingStatus` leaves it set, which `chk_elections_admin_closed_not_open` refuses with 23514); on a sealed election answers 409, never 500. |
| DEV-E2 | endpoint | PATCH | `/admin/elections/{electionID}` | status | 24 | Edits that touch the voting window or status of a sealed election answer 409 (`elections_sealed_immutable` raises P0001; Go has no sealed state); never 500. |
| DEV-E3 | endpoint | PUT | `/admin/elections/{electionID}/phases` | status | 24 | Phase-time edits on a sealed election answer 409 instead of a P0001 500; on an unsealed election, extending voting clears `admin_closed_at` as in DEV-E1, and reopens voting that only the schedule had closed. Every change of the end once voting was opened writes an audit row; one that would make the automatic seal due at once (an end more than 60 minutes past) answers 409 `VOTING_END_TOO_EARLY`, also on `PUT /admin/elections/{electionID}`. |
| DEV-E5 | page | - | `ELECTION_BUSY` | skip | 24 | `POST /admin/elections/{electionID}/actions/{open-voting,close-voting,archive,seal}` answer 503 `ELECTION_BUSY` with `Retry-After` when the election's lock does not come within the query timeout because votes keep being recorded; nothing was changed. Go waits without a limit. Own test `tests/integration/server/close-busy.test.ts`. |
| DEV-E6 | page | - | `DRAFT` | skip | 36 | Voting opens by its schedule from `DRAFT` too, on the first read, cast or check-in at or after the start; Go left a draft to an admin, but no route moves an election out of `DRAFT`. Decided by the user on 2026-12-22. The button stays as a backup. `GET /admin/elections/{electionID}/settings` applies a due opening or end before it answers. So that a schedule nobody moved does no lasting harm: a later start saved while nobody has voted puts an opened or ended election back to `DRAFT` (audit `election.withdraw_opening`); with a vote it only pauses voting until that start, and the clock never seals an election without a vote. The settings page does not offer opening without a saved voting schedule; the endpoint still allows it, as Go. Own tests: `tests/integration/server/sealing.test.ts`, `tests/integration/server/admin-elections.test.ts`, `voting.test.ts`, `tps-checkin.test.ts`. |
| DEV-E4 | endpoint | PATCH | `/admin/elections/{electionID}/voters/{voterID}` | status | 26 | Status values VOTED and BLOCKED no longer exist (C14): VOTED answers 422; BLOCKED is routed to the blacklist path (`is_eligible = false`) or answers 422 — never a 22P02 500. The live SPA still sends them (`pemira/src/services/adminElectionVoters.ts:7`). |
| DEV-C4 | endpoint | GET | `/elections/current-for-registration` | skip | 20 | Not ported: unused by any client (endpoint matrix #20) and tied to self-registration, which is not ported (DEV-A1). Unported `/api/v1` paths answer 404. |
| DEV-C5 | endpoint | GET | `/elections/{electionID}/candidates/{candidateID}/media/profile` | skip | 20 | The photo is read from the media bucket by `candidate_media.storage_path` (C6) and served only for a published (or APPROVED) candidate of that election, with its stored image type and a public short cache; Go fetched `candidates.photo_url` (any URL, server-side) for any candidate of any election and labelled it `image/jpeg`. Not in the scenario; own test `tests/integration/server/public-reads.test.ts`. |
| DEV-W1 | page | - | `/voters/me/*`, `/elections/{electionID}/me/*` for an account without a voter | skip | 21 | Go's `GetVoterID` falls back to the user id, so such an account reads and writes the voter with that number; Next answers 403 `FORBIDDEN` (profile, voting method, stats, photo, election status), 404 on complete-profile as the golden does, and 403 `VOTER_MAPPING_MISSING` on me/status and me/history (Go's history: 500). Own test `tests/integration/server/voter-self.test.ts`. |
| DEV-W2 | page | - | `PUT /voters/me/profile` identity fields | skip | 21 | Go drops `faculty_code`, `study_program_code`, `cohort_year` and `class_label`, which the profile page sends; Next writes those that resolve against the master data for the voter's type, so the identity triggers run, and lists them in `updated_fields`. Own test as DEV-W1. |
| DEV-W3 | endpoint | POST | `/voters/me/elections/{electionID}/register` | skip | 21 | Not ported: self-enrolment (accounts and the roll come from the committee, DEV-A1); no live caller (endpoint matrix #38). |
| DEV-V14 | step | - | `voter.complete-profile.studentA.after` | status | 22 | The online cast writes `election_voters.voted_at` (voter-side copy, C14), so the profile shows the vote; Go left the column null and says "not voted" after a vote. |
| DEV-V15 | step | - | `voter.election-status.studentA.after` | status | 22 | As DEV-V14: the status shows the time of the vote. |
| DEV-V16 | step | - | `voting.online.cast.admin` | skip | 22 | An account without a voter gets 403 `VOTER_MAPPING_MISSING`; Go answers 409. |
| DEV-V17 | step | - | `voting.online.cast.draft-candidate` | skip | 22 | Only APPROVED or PUBLISHED candidates that are not deleted can be voted for, else 404 `CANDIDATE_NOT_FOUND`; Go accepts a ballot for a DRAFT and for a soft-deleted candidate. |
| DEV-V18 | endpoint | POST | `/voters/{voterID}/tps/qr` | skip | 22 | Replaced by `POST /voters/me/tps/qr/rotate`; the QR itself comes from `GET /voters/me/tps/qr` (docs/tps-flow.md). |
| DEV-V19 | endpoint | GET | `/admin/elections/{electionID}/voters` | status | 26 | The golden's lists hold the three self-registered voters (DEV-A1) and a public `digital_signature_url`; signatures are private, so the list has none. Each row has `activation_status`, also a filter (step 29). A blacklisted voter shows status `BLOCKED`. The seeded voters' rows are compared field for field by `admin-voters-golden.test.ts`. |
| DEV-V24 | page | - | `casts per voter` | skip | 22 | At most 30 casts per voter and minute over `POST /voting/online/cast` and `POST /voting/tps/cast` together: 429 `RATE_LIMITED` with `Retry-After`, meaning "outcome unknown". A voter who has voted is never refused. Go has no limit. Own test `tests/integration/server/cast-throttle.test.ts`. |
| DEV-V20 | endpoint | GET | `/admin/elections/{electionID}/voters/{voterID}` | status | 26 | `digital_signature_url` is the app path of DEV-V23 (Go: a public storage URL); an added voter has an account from the start (`has_account: true`); `election_voter_status` (the status as the list shows it) and `academic_status` are added, both for the edit page. The rest of both bodies is compared by the same test. |
| DEV-V23 | endpoint | GET | `/admin/elections/{electionID}/voters/{voterID}/signature` | skip | 26 | New: the signature image from the private bucket, admins only; no answer names its storage path. No Go equivalent. |
| DEV-V21 | endpoint | GET | `/admin/voters` | status | 26 | No self-registered voters; `limit` capped at 100 (Go: none); voter 4 keeps the fields an upsert did not send (step 26 notes). The shared voters are compared by the same test. |
| DEV-V22 | endpoint | GET | `/admin/elections/{electionID}/voters/signatures/export` | skip | 26 | New: signature sheet of one station (`tps_id`) or faculty (`faculty_code`), at most 200 voters per file (DEV-V13). No Go equivalent. |
<!-- deviations:end -->

## Not deviations (recorded for clarity)

- **Timestamps** are serialised by `JSON.stringify` (`2026-12-21T03:04:05.123Z`); Go writes RFC 3339 with the
  process's offset and nanoseconds. Both are masked to `<ts>` by the normalizer, so they compare equal; clients
  parse either. `date` columns are sent as `YYYY-MM-DD` (Go: a midnight timestamp), also `<ts>` after masking.
  Proven by `tests/integration/server/db.test.ts` ("serialises like the golden").
- **int8** values are JSON numbers, as in Go; a value beyond 2^53 is an error, never a rounded id.
- `GET /health` and `GET /api/v1/` (ported in step 13) answer Go's bodies; they are not in the scenario.
  `/api/v1/` is redirected to `/api/v1` (308) before any rewrite; Go answers both.
- Trailing slashes: Next.js redirects `/x/` to `/x` (308); the frontend never sends a trailing slash, and the
  scenario does not either.
- Response headers other than `Content-Type` and `Location` are not compared (caching headers, `X-Request-Id` and
  `Retry-After` are new on purpose: `src/server/http/`).
- A 503 with `Retry-After` when no database client is available within `DB_ACQUIRE_TIMEOUT_MS` has no Go
  counterpart (Go blocks); no scenario step reaches it.
- `GET /voting/tps/status` is a stub in Go with no frontend caller: rebuilt in step 31, never golden.

## Open for the step that ports the route

- `GET /admin/elections/{electionID}`: decided in step 24, the API answers the stored status (DEV-M10).

## Step 22 notes (online voting)

- New endpoints: `GET /voters/me/tps/qr` and `POST /voters/me/tps/qr/rotate`. The caller's own voter only, so no
  voter id in the path.
- `POST /voting/online/cast` needs an `Idempotency-Key` header (UUID v4); without one it answers 400. The scenario
  sends one per ballot; Go ignores the header. Refusals keep Go's status, among them 400 `ELECTION_NOT_OPEN` for an
  election that is not open or has ended, and 404 for a candidate of another election.
- The success body is `{voted, method, voted_at}`; the same body answers a retry with the same key, and
  `details` of the 409 `ALREADY_VOTED` carries method and time for any other key.
- `POST /voting/online/signature` takes a PNG only, needs a recorded online vote, and is accepted once.

## Step 21 notes (voter self-service)

- `me/status`: `preferred_method` is `election_voters.voting_method`; `online_allowed`/`tps_allowed` are "enabled by
  the election and `is_eligible`" (Q3). `GET /voters/me/elections/{id}/status` derives `is_blacklisted` from
  `is_eligible` (Go: always false).
- `preferred_method` of the complete profile is null for a voter not on that election's roll (Go fell back to
  `voters.voting_method`, dropped by C14); changing the preference there answers 404.
- `me/history` reads `voter_tps_qr` (no `is_active`, so no "(inactive)") and `tps_checkins.used_at`.
- The golden test clears `election_voters.voted_at` of the seeded election 6, which the oracle seed left null.

## Step 17 notes (activation and reset codes)

- `POST /admin/voters/{voterID}/reset-code` issues ACTIVATE (7 days) while the account has no password and RESET
  (15 minutes) afterwards (`docs/tps-flow.md`, section 7), and revokes a code the voter still has. 201 with
  `{voter_id, identifier, name, purpose, code, expires_at}`; 409 `ACCOUNT_MISSING` or `ACCOUNT_INACTIVE`.
- `POST /auth/set-password` answers every bad code, unknown identifier or blocked account with the same 400
  `INVALID_CODE`. The password rule is that of `change-password` (8 to 1024 bytes); it answers 422. It does not sign in.

## Step 15 notes (sessions)

- **Origin allow-list.** Every non-GET request needs an `Origin` header listed in `APP_ORIGINS` (on a preview also
  the deployment's own URLs), else 403 `ORIGIN_NOT_ALLOWED`; Go checks nothing. Enforced by `route()` for every
  handler (`src/server/http/origin.ts`). The contract harness sends a same-origin `Origin`, as a browser does.
- **Profile of `auth/login` and `auth/me`.** Go answers an empty `profile` when any text column of the voter, lecturer
  or staff row is NULL (golden `auth.me.lecturer`: a lecturer without a department has not even a name). Kept.
- **Session limit.** `online_max_sessions_per_voter` belongs to an election: the strictest value among the elections
  the voter is enrolled in whose voting has not ended applies; Go stores it and never enforces it.
- `GET /auth/logout-page` and `POST /tps-panel/auth/login` have no caller and are not ported (endpoint matrix).

## Step 20 notes (public reads)

- DEV-C1/C2 are checked by their own test, not skipped silently: `tests/integration/contract/public-reads-golden.test.ts`
  compares every public candidate step with its golden minus exactly `stats` and `qr_code`.
- Lazy status update: Go's transitions and boundary instants are kept (open at `voting_start_at` inclusive from
  REGISTRATION, VERIFICATION, CAMPAIGN, QUIET_PERIOD; close to VOTING_CLOSED at `voting_end_at` inclusive). Go's
  `REGISTRATION_OPEN` is not in the target enum. Where Go's UPDATE would fail and be ignored (an admin-closed
  election, `chk_elections_admin_closed_not_open`), the target's compare-and-set UPDATE matches no row instead:
  same answer, no error. The update runs in its own transaction with a 1 s `lock_timeout`; behind a close or seal
  the read answers with the status it read. None of this shows in the goldens (the fixtures sit mid-phase).
- Empty master lists answer `"data": null`, as Go's nil slices do (no golden has an empty list).

## Step 26 notes (voter roll and exports)

- `{voterID}` is the enrolment (`election_voters.id`) on every path. Go's blacklist and unblacklist fall back to a voter
  id when no enrolment has the number, which can block someone else; Next answers 404.
- Status (DEV-E4): PATCH refuses `VOTED` and `BLOCKED` with 422 and `details.field = "status"`, except when the voter
  already is just that: then the status is left alone. The edit page sends only the fields that were changed.
  POST refuses both with 400. Answers show `BLOCKED` for a blacklisted voter, else the stored status; that someone voted
  is `has_voted`, as in the goldens. The filters `status=VOTED` and `status=BLOCKED` work.
- PATCH also applies the fields of the voter the edit page sends (name, email, faculty, programme, semester, type); Go
  drops them and answers 200. Once the voter has voted, name, email, faculty, programme and semester answer 403
  `VOTER_HAS_VOTED` in PATCH and PUT, and in POST when the value differs; type, status and method can still change.
- The text `-` (what the pages show for no value) counts as not given in PATCH, PUT and POST.
- A changed email in PATCH, PUT or POST also becomes the email of the voter's account; if it belongs to another account
  the answer is 409 `DUPLICATE` and nothing changes.
- POST refuses a voter who is not on the roll yet with 409 `VOTING_ENDED` once voting has ended.
- POST on an enrolled voter leaves what the body does not give; Go writes NULL or the default over it. A faculty or
  programme name without a code gets its code from the master data. An identifier or email that belongs to another
  account answers 409 `DUPLICATE`.
- Delete (DEV-V8): 403 `VOTER_HAS_VOTED`, or 409 `VOTER_LOCKED` once voting has opened. A voter on no other roll is
  removed with the account; the identity row (`students`, `lecturers`, `staff_members`) stays. Go keeps the voter.
  The audit row holds the NIM. Deleting an enrolment that was blacklisted reactivates the account under the rule below.
- Unblacklisting reactivates the account unless another election still blocks the voter. For a voter who is not
  blacklisted it changes nothing, so an account an admin deactivated stays inactive.
- Reading a signature image writes audit action `voter.signature_view`.
- `search` finds its text literally: `%` and `_` are no wildcards.
- `GET .../voters/lookup` is broken in Go (scans 20 of 21 columns) and in no scenario step; Next answers Go's intended shape.
- The roll export holds every matching voter (Go: the first 100, its 10,000 being capped by the pager), validates its
  filters like the list, and writes audit action `roll.export`; the sheets write `roll.signatures_export`. A sheet lists
  the voters of the group who signed; an online voter belongs to their preferred station. A larger group answers 422
  `SHEET_TOO_LARGE` with the number of parts, fetched with `part=1..n`.
- Roll export measured with `node scripts/db/docker-pg.mjs -- node --conditions=react-server --import tsx
  tests/measure/roll-export.mts` in a container limited to 1 CPU and 2 GB: 10,000 rows in 1.79 s (first byte after
  568 ms, 1.66 s CPU), file 0.9 MB in 101 chunks, memory 118.7 MB before and 162.0 MB at the peak. That is within half
  of the 300 s and 2 GB limits.

## Step 28 notes (voter roll import)

- Format, answers and error codes: `docs/import-format.md`. Go's column names and required columns are kept; `voter_type`
  is new, header names are matched in any case, and a semicolon is accepted as delimiter.
- Go refuses the whole file for one bad `cohort_year` or a ragged row; Next refuses the row and lists it. A lecturer or
  staff member needs no cohort year.
- Go's import writes only `voters` and `voter_status`; Next makes the voter fully present through `enrolVoters`. For an
  enrolled voter only identity fields change, a blank cell keeps the stored value, and nothing is ever removed.
- `POST .../voters/import` itself does not exist in Next.

## Step 31 notes (station voting, server)

- Specification, answers and error codes: `docs/tps-flow.md`; every server rule of its section 11 has a test of that name in
  `tests/integration/server/tps-checkin.test.ts` or, for the pairs under contention, `tps-concurrency.test.ts`.
- `CHECKIN_NOT_PENDING` is 409 (400 in Go). `/voting/tps/status` answers the six check-in states, never `CHECKED_IN` or `VOTED`.
- The list's filter is `status=OPEN|ALL|<state>`, and it pages with `before` (the last id seen) instead of page numbers.
- A panel route of a station the operator is not assigned to answers 403 `TPS_ACCESS_DENIED` whether or not it exists.
- `SERVICE_BUSY` of the specification is the application's one 503 code, `SERVICE_UNAVAILABLE`, with `Retry-After`.

## Step 29 notes (activation codes in bulk)

- `POST .../voters/activation-codes` `{filter?, count_only?}`: 201 `{batch_id, expires_at, issued, skipped,
  skipped_other_elections, codes}`, or 200 with `batch_id` null when nobody needed a code. With `count_only: true` it
  issues nothing and answers `{count, skipped}`. `skipped` counts `live_code`, `activated`, `inactive` (blacklisted or
  deactivated) and `no_account`. The answer is streamed. An unknown, malformed or blank filter field answers 400: ignored, it
  would reach the whole election. Works in every phase of the election.
- `POST .../revoke` `{batch_id | filter, confirm_count?}`: without `confirm_count` 200 `{count, other_elections,
  revoked: false}` and nothing changes; with it `revoked: true`, or 409 `COUNT_CHANGED` with the present count and nothing revoked.
  A filter reaches every live activation code of its voters, also a single one and one issued for another election
  (counted in `other_elections`, which the page shows before the confirmation); reset codes stay.
- `PATCH /admin/users/{userID}`: a change of the role or of the linked voter revokes the account's live codes.
- The name next to a code is `voters.name`, which an import corrects; the account's own name may be older.
- Audit actions `account.code.issue` and `account.code.revoke`. The batch list is read from the former, so those rows
  must be kept for at least the 7 days a code lives.
- 503 `CODES_BUSY`: a wait for an account exceeded the query timeout and nothing was committed.
- Measured with `node scripts/db/docker-pg.mjs -- node --conditions=react-server --import tsx
  tests/measure/activation-codes.mts` in a container limited to 1 CPU and 2 GB: 10,000 codes in 0.78 s (0.44 s CPU),
  answer 1.3 MB, memory 122.1 MB before and 160.7 MB at the peak.

## Steps 32 and 33 notes (station voting, screens)

- `/voting-tps/scan-candidate` redirects to `/voting-tps/vote` and `/tps-panel/mode-voting` to `/tps-panel` (307): there
  is no ballot QR and no voting room.
- `Permissions-Policy` is `camera=()` except on `/voting-tps/scanner`, `/tps-panel/scan-qr` and `/admin/tps/panel`. The
  policy belongs to the document, so these pages are opened by a full page load (`src/utils/cameraPage.ts`).
- The phone stores the cast key (`sessionStorage['tps-cast-key:<account id>:<checkin id>']`) when a cast starts, not when the ballot
  is first rendered, and removes it once the outcome is known. A stored key therefore means "outcome unknown".
- The panel keeps no state of its own: the station comes from `tpsId` in the URL, everything else from the server.
