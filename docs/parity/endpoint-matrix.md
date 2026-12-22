# Endpoint usage matrix (parity step 1)

Status: complete for step 1. Section 9 ("Broken in Go") was filled by step 3.

Sources (read-only): `pemira/src/**` (Vite SPA) and `pemira-api/cmd/api/main.go` plus every package-level `RegisterRoutes`/`Mount` that `main.go` calls. All paths below are under `/api/v1` unless they start with another absolute prefix. Generated on 2026-12-20 from the working trees as they are on disk (both repos last committed 2025-12-22).

## 1. Authoritative route count

**162 route registrations** (157 distinct METHOD+path), of which **159 are under `/api/v1`**. This number replaces the plan's estimate ("about 160", "162", "137 direct registrations") in Context > Backend > HTTP surface.

| Part | Count |
|---|---|
| Registered directly in `cmd/api/main.go` (incl. `/health`, `/metrics`, `GET /api/v1/`) | 143 |
| Registered by package functions that `main.go` calls: `ws.Handler.RegisterRoutes` (1), `voter.ProfileHandler.RegisterRoutes` (6), `monitoring.Handler.RegisterRoutes` (3), `analytics.Handler.Mount` (9) | 19 |
| Outside `/api/v1`: `GET /health`, `/metrics` (`r.Handle`, all methods, counted once), `GET /ws/{channel}` | 3 |
| METHOD+path registered twice (`main.go:307-311` and again at `main.go:430-434`) | 5 duplicates |
| **Unreachable in Go** (registered, but chi never routes to them; see section 4) | 12 |
| Reachable endpoints | 150 |

Package `RegisterRoutes` functions that exist but are **not** called from `main.go`, so they register nothing: `internal/audit/http_handler.go:21`, `internal/voting/http_handler.go:61`, `internal/announcement/http_handler.go:28`, `internal/voter/http_handler.go:21`, `internal/election/http_handler.go:31`, `internal/tps/http_handler.go:59` (+ `MountPublic`/`MountPanel`), `internal/tps/websocket_handler.go:143`, `internal/tps/http_handler_checkin.go:22` (gorilla/mux, only from `setup_*example.go`).

### Method (reproducible)

Two independent derivations that agree exactly:

1. **Static parse** — `tools/go_routes.py pemira-api` walks `main.go` from `chi.NewRouter()` to `http.Server{`, tracks `r.Route` prefixes, `r.Group` blocks and `r.Use(httpMiddleware.X)` by brace depth, and inlines the four package functions listed above. Output: one row per registration with source line, handler and auth chain (162 rows).
2. **Runtime walk** — `tools/gen_route_walker.py` turns a scratch copy of `pemira-api` (copied with `rsync --exclude='.env*' --exclude='backup/' --exclude='.git/'`; no secret or dump is read) into `cmd/walk`, which builds the router from the very same `main.go` lines with a fixed test JWT secret and a pool pointed at `127.0.0.1:1` (no database). `go run ./cmd/walk walk` prints `chi.Walk` output: 170 lines = 162 registrations with `/metrics` expanded to 9 methods.
3. Cross-check: the static list (with `ANY /metrics` as `GET`) and the `chi.Walk` list are identical as multisets (`diff` empty).
4. **Probes** — `go run ./cmd/walk probe < requests.txt` sends each concrete request through the real router with a `SUPER_ADMIN` token carrying `voter_id`, and prints the status and the chi `RoutePattern` that matched. A plain-text `404 page not found` means chi found no handler; a JSON error or 500 (database unreachable) means a handler ran. One probe per Go route (plus the no-trailing-slash form of every sub-router root) and one probe per frontend request were run.

```
rsync -a --exclude='.env*' --exclude='backup/' --exclude='.git/' pemira-api/ $SCRATCH/api/
python3 docs/parity/tools/go_routes.py pemira-api > go_routes.tsv
python3 docs/parity/tools/gen_route_walker.py $SCRATCH/api && (cd $SCRATCH/api && go run ./cmd/walk walk)
python3 docs/parity/tools/extract_frontend_calls.py pemira/src > calls.tsv
(cd $SCRATCH/api && go run ./cmd/walk probe < routes_requests.txt) > routes_probe.out
(cd $SCRATCH/api && go run ./cmd/walk probe < frontend_requests.txt) > frontend_probe.out
python3 docs/parity/tools/build_matrix.py go_routes.tsv routes_probe.out docs/parity/tools/frontend_calls_resolved.tsv frontend_probe.out
```

`routes_requests.txt` substitutes `{electionID}=1, {tpsID}=2, {candidateID}=3, {voterID}=4, {userID}=5, {mediaID}=6, {slot}=primary, {checkinId|checkinID}=7, {channel}=x`; `frontend_requests.txt` is `frontend_calls_resolved.tsv` with the same substitution (plus `{type}=student`, `{identifier}=123`).

## 2. Labels and counts

| Label | Meaning | Count |
|---|---|---|
| used | at least one live or fallback frontend request routes to it (verified by probe) | **97** |
| alias | no live caller, but the same Go handler is reachable and used through another path (port as a thin alias or drop) | **9** |
| unused | no live or fallback frontend caller; dead or conditional callers are listed in the row | **56** |

Aliases: `POST /admin/elections/{id}/open-voting` and `/close-voting` (frontend uses `/actions/...`); the five shadowed duplicates at `main.go:307-311`; `GET /admin/tps/{tpsID}/allocation` and `/activity` (same `tpsAdminHandler` as the election-scoped paths that are used).

## 3. Frontend call sites

- **132 call sites**: 118 `apiRequest(...)` calls (`pemira/src/utils/apiClient.ts`) and **14 raw `fetch(...)` calls that bypass `apiClient.ts`**. They live in `pemira/src/services/*` (21 modules), `pemira/src/hooks/useAdminAuth.tsx` and `pemira/src/pages/VotingOnline.tsx`; no other file under `pemira/src` calls the API (no axios, XHR, `EventSource`, `WebSocket`, `sendBeacon`; no API URL used as an `<img src>` other than the branding redirect below). Extracted with `tools/extract_frontend_calls.py`.
- These expand to **138 request variants** (`tools/frontend_calls_resolved.tsv`): one call site can send two different paths (`createTpsCheckin` scan/manual; `adminTps.ts` election-scoped or `/admin/tps/...`).
- Reachability of each variant: **live 100**, **fallback 10** (sent only on an error path of another call), **cond 5** (sent only if `activeElectionId` is falsy, which `getActiveElectionId()` never returns), **dead 23** (the enclosing export is never imported, or only by `pemira/src/pages/Register.tsx`, which no route renders). Reachability was computed by `extract_frontend_calls.py` (importers + same-file calls of the enclosing export) and checked by hand.
- **134 of 138 variants map to a Go route; 4 are broken calls** (section 5). The frontend reaches 97 distinct Go routes.

### Trailing slashes

- The frontend never sends a trailing slash: every one of the 138 paths starts with `/` and has no `/` before `?` or the end. Paths are joined as `${API_BASE_URL}${path}`, so a `VITE_API_BASE_URL` ending in `/` would produce `//`; `adminCandidateMedia.ts:20` rebuilds the base with `API_BASE_URL.replace('/api/v1', '')`.
- In Go, the 11 sub-router roots (`r.Route(...)` + `r.Get/Post/Put("/")`, 18 registrations: `/admin/elections`, `/admin/elections/{id}/phases|settings|branding|tps|candidates|voters`, `/admin/voters`, `/admin/users`, `/admin/settings`, `/admin/tps`) answer both with and without the slash (probed). Every other route answers only without the slash (`GET /elections/current/` and `GET /admin/tps/2/` return chi 404, probed). The `chi.Walk` spelling of the roots ends in `/`; the table below shows them that way.
- Consequence for Next.js: keep the default `trailingSlash: false`. A trailing-slash request is then redirected (308) to the slash-less route, which is a superset of the Go behaviour; no frontend call depends on the difference.

## 4. Unreachable in Go (found by probing)

`r.Route("/admin/elections/{electionID}/tps/{tpsID}", ...)` at `main.go:417` mounts a sub-router on the `/api/v1` mux. chi registers a mount for the exact path, the path plus `/`, and the path plus `/*`, for all methods. The `/admin/elections` sub-router mounted at `main.go:267` therefore never sees any request under `/admin/elections/{id}/tps/{x}`:

- `GET|PUT|DELETE /admin/elections/{id}/tps/{tpsID}` (`main.go:301-303`), `GET .../qr`, `POST .../qr/rotate`, `GET .../qr/print` (`main.go:304-306`): chi 404.
- `GET /admin/elections/{id}/tps/monitor` (`main.go:351`): `monitor` is captured as `{tpsID}` and the panel sub-router has no `/` route, so chi 404. This is the route behind `ListMonitorForElection`, the query that reads `votes.created_at` (`internal/tps/admin_repository_pgx.go:582`), so that query is never executed in production.
- The five duplicates at `main.go:307-311` (operators GET/POST/DELETE, allocation, activity): the copies at `main.go:430-434` answer instead (same handlers, admin-only either way).

No frontend call targets any of the 12. They are labelled unused/alias and are not ported unless a later step decides otherwise; the frontend uses `/admin/tps/{tpsID}...` for TPS detail and QR.

## 5. Broken calls (frontend calls with no Go route)

See the generated table "Frontend calls with no Go route" below. Summary:

| Call site | Request | Reach | Decision |
|---|---|---|---|
| `pemira/src/services/tpsPanel.ts:154` | `POST /admin/elections/{id}/tps/{tpsID}/checkins/{checkinID}/approve` | live (`useTPSPanelStore.tsx:272`) | Always 404 in Go today. Parity = 404; whether to implement approve/reject is a product decision for step 23 (deviation register if implemented). |
| `pemira/src/services/tpsPanel.ts:158` | `POST .../checkins/{checkinID}/reject` | live (`useTPSPanelStore.tsx:280`) | as above |
| `pemira/src/services/adminDpt.ts:381` | `GET /admin/voters/{voterID}` | fallback (only for synthetic `voter_X` ids after the list search finds nothing; the caller swallows the error and returns `null`) | not ported; the 404 is the expected result |
| `pemira/src/services/auth.ts:163` | `GET /voters/register/check/{type}/{identifier}` | dead | not ported; remove the client function in step 23 |

## 6. Decisions for known oddities

- **`POST /tps-panel/auth/login`** (`main.go:210`): no frontend caller (verified: no call site matches; TPS operators sign in through `POST /auth/login` from `/admin/login`, `useAdminAuth.tsx:81`). **Not ported.**
- **`GET /voting/receipt`** (`main.go:259`): stub that always answers `has_voted: false` (`internal/voting/service.go:389-396`). **No frontend caller → not ported.** Its output must never be recorded as golden in step 3.
- **`GET /voting/tps/status`** (`main.go:258`): also a stub (always `eligible: false, reason: TPS_REQUIRED`, `service.go:378-386`); no frontend caller → not ported, never golden.
- **`POST /auth/refresh`**: the only caller (`auth.ts:199`) is dead; refresh is re-implemented by fix (b) in steps 12/23, not ported for parity.
- **`POST /auth/reset-password`**: live caller `pemira/src/pages/ResetPassword.tsx:86` via `auth.ts:106`; this is defect 1, replaced by step 13.
- **`GET /admin/elections/{id}/settings` from public code** (`publicElection.ts:106`): sent without a token as the third fallback of `fetchCurrentElection`; always 401 in Go. Parity = 401.
- **Voter-side TPS voting does not call the API.** `pemira/src/pages/TPSVoting.tsx:59-81` builds the vote from `mockCandidates`, a client-generated token and a `setTimeout`, and stores it in `sessionStorage['voteData']`; `TPSScanner.tsx`, `VotingTPS.tsx`, `TPSPanelVotingRoom.tsx` import mock data only. Consequently every TPS vote-writing route (`POST /voting/tps/cast`, `/voting/tps/ballots/cast-from-qr`, `/tps/{tpsID}/checkins/{checkinID}/scan-candidate`) and the voter-side TPS helpers (`POST /voting/tps/ballots/parse-qr`, `POST /tps/checkin/scan`, `GET /tps/checkin/status`, `POST /tps/{tpsID}/checkins`) are unused; TPS check-in happens only through the operator panel (`.../checkin/scan`, `.../checkin/manual`, used). The only vote-writing route the frontend uses is `POST /voting/online/cast`. **This needs a decision before steps 16 and 24 (port the TPS vote paths for a future UI, or drop them).**
- **Voter roll CSV import has no live caller.** Both `importDptCsv` (`adminDpt.ts:509`) and `importVotersCsv` (`adminElectionVoters.ts:198`) are dead; `pemira/src/pages/AdminDPTImport.tsx` is a mock wizard (hard-coded preview counts at line 11). Relevant to step 20.
- **Analytics**: none of the 9 `/admin/elections/{id}/analytics/*` routes has a frontend caller (confirms the plan's statement).

## 7. Routes flagged for size (> 4 MB) and for the secrecy sub-plan

Size (Vercel: 4.5 MB request body, 4.5 MB non-streamed response):

| Route | Label | Why |
|---|---|---|
| `POST /admin/elections/{id}/voters/import` | unused | multipart CSV up to 10 MB (`internal/dpt/http_handler.go:41`) |
| `GET /admin/elections/{id}/voters/export` | used (`adminDpt.ts:536`) | XLSX of up to 10,000 voters with each signature image embedded (`internal/electionvoter/export.go:42-45,136-150`) |
| `POST /voting/online/signature` | used (`VotingOnline.tsx:273`) | base64 PNG in JSON; Go sets no body limit (`internal/voting/service.go:1022-1060`) |
| `GET /admin/voters` | used (fallback, `adminDpt.ts:354`) | `limit` query has no upper cap (`internal/dpt/http_handler.go:145`); the election-scoped list is capped at 100 (`internal/shared/pagination.go:27`) |
| near the limit, not over: `POST /admin/candidates/{id}/media`, `POST .../media/profile` (file <= 3 MB plus 512 KB form, `candidate/admin_http_handler.go:671`), `GET /admin/candidates/{id}/media/{mediaID}` (bytea <= 3 MB); branding logo <= 2 MB | | |

Secrecy: **32 registrations** read or write `votes`, `vote_tokens`, `voter_status.vote_token_hash`, `tps_ballot_scans` or `vote_stats` (14 of them used by the frontend). Each carries a **SECRECY** flag in the route table with the tables and access type. Derived by tracing each handler to the SQL that names one of these tables (`grep -E '\b(votes|vote_tokens|tps_ballot_scans|vote_stats)\b|vote_token_hash'` over `internal/**/*.go` and `internal/analytics/queries/*.sql`, excluding dead `internal/voting/transaction.go` and `service_tps.go`). Points worth noting:

- The public candidate list and detail (`GET /elections/{id}/candidates[/{candidateID}]`, used and polled) return per-candidate vote totals during voting (`internal/candidate/service.go:126,208`). This is link L7 in the plan's terms and is in scope for the "numbers only after sealing" rule.
- `POST /voters/{voterID}/tps/qr`, `GET /voters/{voterID}/tps/qr`, `POST /voting/online/signature` and `POST /voting/tps/ballots/parse-qr` do not touch votes but read (and the signature route rewrites) the full `voter_status` row including `vote_token_hash` (`internal/voting/repository_voter.go:20,62,101`).
- `GET .../analytics/heatmap/faculty-candidate`, `.../cohort-breakdown` and `.../dashboard` join votes to voters through `vote_tokens.token_hash = voter_status.vote_token_hash` (`analytics_05_*.sql:13,30`, `analytics_07_*.sql:14`).
- Not flagged although near the topic: `GET /elections/{id}/me/status|history`, `GET /voters/me/elections/{id}/status`, `GET .../analytics/by-faculty`, `GET /admin/monitoring/participation/{id}` read `voter_status.has_voted/voted_at` only (no hash).

## 8. Browser storage inventory (for step 23)

| Key | Store | Written | Read | Removed | Content |
|---|---|---|---|---|---|
| `currentUser` | sessionStorage | `pemira/src/hooks/useVotingSession.ts:46` | `useVotingSession.ts:33` | `useVotingSession.ts:48` | voter session incl. `accessToken`, optional `refreshToken`, user profile (`AuthenticatedSession`, `useVotingSession.ts:12`) |
| `adminAuth` | localStorage | `pemira/src/hooks/useAdminAuth.tsx:40` (key constant at :25) | `useAdminAuth.tsx:29` | `useAdminAuth.tsx:41` | admin/operator token bundle |
| `scannedQR` | sessionStorage | `pemira/src/pages/TPSScanner.tsx:38` | `TPSValidation.tsx:37`, `TPSVoting.tsx:30` | `TPSValidation.tsx:50,65,70`, `TPSVoting.tsx:38,77` | scanned TPS QR payload |
| `votingMode` | sessionStorage | `pemira/src/pages/TPSValidation.tsx:60` | never read | `TPSVoting.tsx:78` | `'tps'` |
| `voteData` | sessionStorage | `pemira/src/pages/TPSVoting.tsx:76` | `TPSSuccess.tsx:26` | never | mock TPS vote record incl. chosen candidate (client-side only) |
| `demoAccount` | sessionStorage | `pemira/src/pages/DemoAccounts.tsx:31` | never read | never | demo NIM and birth date |
| `pemira-branding` | localStorage | `pemira/src/hooks/useElectionSettings.ts:319` (key constant `pemira/src/data/electionSettings.ts:39`) | `pemira/src/components/shared/PemiraLogos.tsx:34` | never | logo URLs (object URLs / redirect targets) |

No other storage key, cookie (`document.cookie`), IndexedDB or Cache API use exists in `pemira/src`.

**`sessionStorage.clear()`**: exactly one, `pemira/src/components/shared/PageHeader.tsx:39` (logout confirm, then `window.location.href = '/'`). It clears `currentUser` and every other sessionStorage key but leaves localStorage (`adminAuth`, `pemira-branding`) intact. No `localStorage.clear()` exists.

### `fetch` calls that bypass `apiClient.ts` (14)

| Call site | Request | Reach | Why raw |
|---|---|---|---|
| `pemira/src/services/adminBranding.ts:26` | `GET /admin/elections/{id}/branding/logo/{slot}` | live | `redirect: 'follow'`, returns `response.url` as image src; 404 means no logo |
| `pemira/src/services/adminBranding.ts:44` | `POST .../branding/logo/{slot}` | live | multipart |
| `pemira/src/services/adminBranding.ts:66` | `DELETE .../branding/logo/{slot}` | live | 404 handling |
| `pemira/src/services/adminCandidateMedia.ts:9` | `GET /admin/candidates/{id}/media/profile` | dead | blob |
| `pemira/src/services/adminCandidateMedia.ts:20` | `GET /elections/{eid}/candidates/{id}/media/profile?t=` | dead | blob, rebuilt base URL |
| `pemira/src/services/adminCandidateMedia.ts:34` | `POST /admin/candidates/{id}/media/profile` | live | multipart |
| `pemira/src/services/adminCandidateMedia.ts:47` | `DELETE /admin/candidates/{id}/media/profile` | live | |
| `pemira/src/services/adminCandidateMedia.ts:67` | `POST /admin/candidates/{id}/media` | live | multipart |
| `pemira/src/services/adminCandidateMedia.ts:80` | `GET /admin/candidates/{id}/media/{mediaID}` | live | blob |
| `pemira/src/services/adminCandidateMedia.ts:90` | `DELETE /admin/candidates/{id}/media/{mediaID}` | live | |
| `pemira/src/services/adminDpt.ts:509` | `POST /admin/elections/{id}/voters/import` | dead | multipart CSV |
| `pemira/src/services/adminDpt.ts:536` | `GET /admin/elections/{id}/voters/export` | live | blob (XLSX) |
| `pemira/src/services/adminElectionVoters.ts:198` | `POST /admin/elections/{id}/voters/import` | dead | multipart CSV |
| `pemira/src/services/adminElectionVoters.ts:227` | `GET /admin/elections/{id}/voters/export` | dead | blob |

All 14 send `Authorization: Bearer <token>` built by hand; with httpOnly cookies (step 23) they need `credentials: 'include'` (same origin: default `same-origin` suffices) and no token argument.

## 9. Broken in Go (filled by step 3)

Found by the golden contract harness (`tests/contract/`, plan step 3): every scenario step that answers 5xx from the
unmodified Go API on the freshly seeded local database. These responses are **not** recorded as golden; the harness
writes them to `tests/contract/golden/broken-in-go.json`, and each has a decision with a `BIW-*` row in
`docs/parity/deviations.md` (the comparer then expects Next.js to differ there); routes without a handler are in `docs/parity/not-ported.md`. Seed and schema: `tests/contract/seed/`
on the PROVISIONAL `db/baseline/schema.sql` (step 2); re-run when the real dump (P1) replaces the baseline.

| Route | Scenario step | Go status on seed | Cause | Decision |
|---|---|---|---|---|
| `GET /admin/elections/{electionID}/tps/{tpsID}/stats/timeline` (used, `tpsPanel.ts:102`) | `tps-panel.stats-timeline` | 500 | `sql: Scan error on column index 0, name "hour": ... string into *time.Time` (query returns the hour as text) | Fix in Next.js: return the hourly series (BIW-1, step 17; source moves to voter-side times in step 24, DEV-C11) |
| `POST /admin/elections` with `online_enabled=false, tps_enabled=false` (used) | `admin.elections.create.no-mode` | 500 | CHECK `chk_election_mode_enabled` violation surfaces as `INTERNAL_ERROR` | Fix in Next.js: 422 `VALIDATION_ERROR` (BIW-2, step 18) |
| `POST /admin/elections/{electionID}/branding/logo/{slot}` (used, `adminBranding.ts:44`) | `admin.branding.logo.upload.primary` | 500 | `INSERT INTO branding_files` omits the NOT NULL `data` column (present in `PRODUCTION_SCHEMA_20251127_092346.txt` and in the baseline); possibly an artefact of the provisional baseline | Fix in Next.js: write `data` as step 18 describes (BIW-3); re-check against the P1 dump |
| `POST /admin/tps` with a duplicate code (used, `adminTps.ts:123`) | `admin.tps.create.duplicate-code` | 500 | unique violation surfaces as `INTERNAL_ERROR` | Fix in Next.js: 409 conflict (BIW-4, step 21) |
| `POST /voting/online/cast` after blacklist + unblacklist of a voter who had voted (used, `VotingOnline.tsx:218`) | `voting.online.cast.after-unblacklist` | 500 | blacklist deletes the vote and resets `voter_status` but leaves the `vote_tokens` row; the re-vote violates `ux_vote_tokens_election_voter` | Fix in Next.js: 409 `ALREADY_VOTED` (BIW-5, step 16); moot from step 24 (DEV-C1) |

`ListMonitorForElection` (`votes.created_at`) sits behind an unreachable route (section 4) and cannot show up here.

Other Go behaviour the harness recorded as golden (not 5xx, so parity applies unless a later step registers a
deviation): a vote for a candidate in `DRAFT` status is accepted (`voting.online.cast.draft-candidate`); a TPS
voter can vote online (`voting.online.cast.tps-voter.after-checkin`); the operator check-in scan does not recognise
the `vqr_` token the voter dashboard shows (`tps-panel.checkin.scan.studentB`, 400), only the `E:..|V:..|T:..`
registration code; re-voting after a blacklist hit a unique-index 500 in an earlier scenario draft (vote_tokens row
not removed by the blacklist), now covered by DEV-R1d.

## 10. Full tables (generated by `tools/build_matrix.py`)

Auth column: `JWTAuth` = any valid JWT; `AuthAdminOnly` = ADMIN or SUPER_ADMIN; `AuthAdminOrTPSOperator` = admin or TPS_OPERATOR; `AuthTPSOperatorOnly` (despite the name, `internal/http/middleware/auth.go:93-97` also admits ADMIN and SUPER_ADMIN). Reach in caller cells: live / fallback / cond / dead as defined in section 3.

### Go route table

| # | Method | Path (under /api/v1 unless absolute) | Registered at | Handler | Auth | Label | Frontend callers (file:line, reach) | Flags |
|---|---|---|---|---|---|---|---|---|
| 1 | GET | `/health` | `cmd/api/main.go:176` | `func` | public | unused | - | - |
| 2 | ANY | `/metrics` | `cmd/api/main.go:182` | `promhttp.Handler()` | public | unused | - | - |
| 3 | GET | `/ws/{channel}` | `internal/ws/handler.go:23` | `h.HandleWebSocket` | public | unused | - | - |
| 4 | GET | `/` | `cmd/api/main.go:188` | `func` | public | unused | - | - |
| 5 | GET | `/meta/faculties-programs` | `cmd/api/main.go:195` | `masterHandler.GetFacultyPrograms` | public | used | `pemira/src/services/meta.ts:60` (live) | - |
| 6 | GET | `/master/faculties` | `cmd/api/main.go:196` | `masterHandler.GetFaculties` | public | used | `pemira/src/services/meta.ts:65` (live) | - |
| 7 | GET | `/master/study-programs` | `cmd/api/main.go:197` | `masterHandler.GetStudyPrograms` | public | used | `pemira/src/services/meta.ts:70` (live) | - |
| 8 | GET | `/master/lecturer-units` | `cmd/api/main.go:198` | `masterHandler.GetLecturerUnits` | public | used | `pemira/src/services/meta.ts:74` (live) | - |
| 9 | GET | `/master/lecturer-positions` | `cmd/api/main.go:199` | `masterHandler.GetLecturerPositions` | public | used | `pemira/src/services/meta.ts:79` (live) | - |
| 10 | GET | `/master/staff-units` | `cmd/api/main.go:200` | `masterHandler.GetStaffUnits` | public | used | `pemira/src/services/meta.ts:83` (live) | - |
| 11 | GET | `/master/staff-positions` | `cmd/api/main.go:201` | `masterHandler.GetStaffPositions` | public | used | `pemira/src/services/meta.ts:87` (live) | - |
| 12 | POST | `/auth/register/student` | `cmd/api/main.go:204` | `authHandler.RegisterStudent` | public | used | `pemira/src/services/auth.ts:122` (live) | - |
| 13 | POST | `/auth/register/lecturer-staff` | `cmd/api/main.go:205` | `authHandler.RegisterLecturerStaff` | public | used | `pemira/src/services/auth.ts:147` (live)<br>`pemira/src/services/auth.ts:181` (dead) | - |
| 14 | POST | `/auth/login` | `cmd/api/main.go:206` | `authHandler.Login` | public | used | `pemira/src/hooks/useAdminAuth.tsx:81` (live)<br>`pemira/src/services/auth.ts:103` (live) | - |
| 15 | POST | `/auth/refresh` | `cmd/api/main.go:207` | `authHandler.RefreshToken` | public | unused | `pemira/src/services/auth.ts:199` (dead) | - |
| 16 | GET | `/auth/logout-page` | `cmd/api/main.go:208` | `authHandler.LogoutPage` | public | unused | - | - |
| 17 | POST | `/auth/reset-password` | `cmd/api/main.go:209` | `authHandler.ResetPassword` | public | used | `pemira/src/services/auth.ts:106` (live) | - |
| 18 | POST | `/tps-panel/auth/login` | `cmd/api/main.go:210` | `tpsPanelAuthHandler.PanelLogin` | public | unused | - | - |
| 19 | GET | `/elections/current` | `cmd/api/main.go:213` | `electionHandler.GetCurrent` | public | used | `pemira/src/services/publicElection.ts:94` (live)<br>`pemira/src/services/publicElection.ts:99` (fallback) | - |
| 20 | GET | `/elections/current-for-registration` | `cmd/api/main.go:214` | `electionHandler.GetCurrentForRegistration` | public | unused | - | - |
| 21 | GET | `/elections` | `cmd/api/main.go:215` | `electionHandler.ListPublic` | public | used | `pemira/src/services/publicElection.ts:83` (fallback) | - |
| 22 | GET | `/elections/{electionID}/phases` | `cmd/api/main.go:216` | `electionHandler.GetPublicPhases` | public | used | `pemira/src/services/publicElection.ts:149` (live) | - |
| 23 | GET | `/elections/{electionID}/timeline` | `cmd/api/main.go:217` | `electionHandler.GetPublicPhases` | public | used | `pemira/src/services/publicElection.ts:149` (fallback) | - |
| 24 | GET | `/elections/{electionID}/qr-codes` | `cmd/api/main.go:218` | `candidateHandler.ListWithQR` | public | used | `pemira/src/services/candidateQr.ts:49` (live) | - |
| 25 | GET | `/elections/{electionID}/candidates/{candidateID}` | `cmd/api/main.go:219` | `candidateHandler.DetailPublic` | public | used | `pemira/src/services/publicCandidates.ts:87` (live) | **SECRECY**: R votes (per-candidate totals via StatsProvider) |
| 26 | GET | `/elections/{electionID}/candidates/{candidateID}/media/profile` | `cmd/api/main.go:220` | `candidateHandler.GetPublicProfileMedia` | public | unused | `pemira/src/services/adminCandidateMedia.ts:20` (dead) | - |
| 27 | GET | `/elections/{electionID}/candidates` | `cmd/api/main.go:221` | `candidateHandler.ListPublic` | public | used | `pemira/src/services/publicCandidates.ts:63` (live) | **SECRECY**: R votes (per-candidate totals via StatsProvider) |
| 28 | GET | `/auth/me` | `cmd/api/main.go:228` | `authHandler.Me` | JWTAuth | used | `pemira/src/hooks/useAdminAuth.tsx:60` (live)<br>`pemira/src/services/auth.ts:203` (live) | - |
| 29 | POST | `/auth/logout` | `cmd/api/main.go:229` | `authHandler.Logout` | JWTAuth | used | `pemira/src/hooks/useAdminAuth.tsx:109` (live) | - |
| 30 | GET | `/voters/me/complete-profile` | `internal/voter/profile_handler.go:25` | `h.GetCompleteProfile` | JWTAuth | used | `pemira/src/services/voterProfile.ts:93` (live) | - |
| 31 | PUT | `/voters/me/profile` | `internal/voter/profile_handler.go:26` | `h.UpdateProfile` | JWTAuth | used | `pemira/src/services/voterProfile.ts:112` (live) | - |
| 32 | PUT | `/voters/me/voting-method` | `internal/voter/profile_handler.go:27` | `h.UpdateVotingMethod` | JWTAuth | unused | `pemira/src/services/voterProfile.ts:145` (dead) | - |
| 33 | POST | `/voters/me/change-password` | `internal/voter/profile_handler.go:28` | `h.ChangePassword` | JWTAuth | used | `pemira/src/services/voterProfile.ts:132` (live) | - |
| 34 | GET | `/voters/me/participation-stats` | `internal/voter/profile_handler.go:29` | `h.GetParticipationStats` | JWTAuth | used | `pemira/src/services/voterProfile.ts:164` (live) | - |
| 35 | DELETE | `/voters/me/photo` | `internal/voter/profile_handler.go:30` | `h.DeletePhoto` | JWTAuth | unused | `pemira/src/services/voterProfile.ts:182` (dead) | - |
| 36 | GET | `/elections/{electionID}/me/status` | `cmd/api/main.go:235` | `electionHandler.GetMeStatus` | JWTAuth | used | `pemira/src/services/voterStatus.ts:56` (fallback) | - |
| 37 | GET | `/elections/{electionID}/me/history` | `cmd/api/main.go:236` | `electionHandler.GetMeHistory` | JWTAuth | used | `pemira/src/services/voterHistory.ts:40` (live) | - |
| 38 | POST | `/voters/me/elections/{electionID}/register` | `cmd/api/main.go:239` | `electionVoterHandler.VoterSelfRegister` | JWTAuth | unused | `pemira/src/services/voterRegistration.ts:27` (dead) | - |
| 39 | GET | `/voters/me/elections/{electionID}/status` | `cmd/api/main.go:240` | `electionVoterHandler.VoterStatus` | JWTAuth | used | `pemira/src/services/voterRegistration.ts:47` (dead)<br>`pemira/src/services/voterStatus.ts:35` (live)<br>`pemira/src/services/voterStatus.ts:63` (dead) | - |
| 40 | GET | `/voters/{voterID}/tps/qr` | `cmd/api/main.go:243` | `votingHandler.GetVoterTPSQR` | JWTAuth | used | `pemira/src/services/voterQr.ts:19` (live) | **SECRECY**: R voter_status.vote_token_hash (GetStatusForUpdate/EnsureStatus) |
| 41 | POST | `/voters/{voterID}/tps/qr` | `cmd/api/main.go:244` | `votingHandler.GenerateVoterTPSQR` | JWTAuth | unused | `pemira/src/services/voterQr.ts:29` (dead) | **SECRECY**: R voter_status.vote_token_hash (GetStatusForUpdate/EnsureStatus) |
| 42 | POST | `/tps/checkin/scan` | `cmd/api/main.go:247` | `tpsHandler.ScanQR` | JWTAuth | unused | - | - |
| 43 | GET | `/tps/checkin/status` | `cmd/api/main.go:248` | `tpsHandler.StudentCheckinStatus` | JWTAuth | unused | - | - |
| 44 | POST | `/voting/online/cast` | `cmd/api/main.go:253` | `votingHandler.CastOnlineVote` | JWTAuth>JWTAuth | used | `pemira/src/pages/VotingOnline.tsx:218` (live) | **SECRECY**: W votes, vote_tokens, vote_stats, voter_status.vote_token_hash |
| 45 | POST | `/voting/online/signature` | `cmd/api/main.go:254` | `votingHandler.SubmitDigitalSignature` | JWTAuth>JWTAuth | used | `pemira/src/pages/VotingOnline.tsx:273` (live) | **SECRECY**: R+W voter_status.vote_token_hash (full-row UpdateStatus); **>4MB**: REQ base64 PNG in JSON, no size cap in Go (voting/service.go:1022-1060) |
| 46 | POST | `/voting/tps/cast` | `cmd/api/main.go:255` | `votingHandler.CastTPSVote` | JWTAuth>JWTAuth | unused | - | **SECRECY**: W votes, vote_tokens, vote_stats, voter_status.vote_token_hash |
| 47 | POST | `/voting/tps/ballots/parse-qr` | `cmd/api/main.go:256` | `votingHandler.ParseBallotQR` | JWTAuth>JWTAuth | unused | - | **SECRECY**: R voter_status.vote_token_hash (SELECT ... FOR UPDATE row) |
| 48 | POST | `/voting/tps/ballots/cast-from-qr` | `cmd/api/main.go:257` | `votingHandler.CastBallotFromQR` | JWTAuth>JWTAuth | unused | - | **SECRECY**: W tps_ballot_scans, votes, voter_status.vote_token_hash |
| 49 | GET | `/voting/tps/status` | `cmd/api/main.go:258` | `votingHandler.GetTPSVotingStatus` | JWTAuth>JWTAuth | unused | - | **STUB**: stub: always eligible=false, TPS_REQUIRED (voting/service.go:378-386) |
| 50 | GET | `/voting/receipt` | `cmd/api/main.go:259` | `votingHandler.GetVotingReceipt` | JWTAuth>JWTAuth | unused | - | **STUB**: stub: always has_voted=false (voting/service.go:389-396) |
| 51 | GET | `/admin/elections/` | `cmd/api/main.go:268` | `electionAdminHandler.List` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminElection.ts:226` (live) | - |
| 52 | POST | `/admin/elections/` | `cmd/api/main.go:269` | `electionAdminHandler.Create` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminElection.ts:246` (live) | - |
| 53 | GET | `/admin/elections/{electionID}` | `cmd/api/main.go:270` | `electionAdminHandler.Get` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminElection.ts:103` (live) | - |
| 54 | PUT | `/admin/elections/{electionID}` | `cmd/api/main.go:271` | `electionAdminHandler.Update` | JWTAuth>AuthAdminOnly | unused | - | - |
| 55 | PATCH | `/admin/elections/{electionID}` | `cmd/api/main.go:272` | `electionAdminHandler.PatchGeneralInfo` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminElection.ts:110` (live) | - |
| 56 | POST | `/admin/elections/{electionID}/open-voting` | `cmd/api/main.go:273` | `electionAdminHandler.OpenVoting` | JWTAuth>AuthAdminOnly | alias | - | - |
| 57 | POST | `/admin/elections/{electionID}/close-voting` | `cmd/api/main.go:274` | `electionAdminHandler.CloseVoting` | JWTAuth>AuthAdminOnly | alias | - | - |
| 58 | POST | `/admin/elections/{electionID}/actions/open-voting` | `cmd/api/main.go:276` | `electionAdminHandler.OpenVoting` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminElection.ts:151` (live) | - |
| 59 | POST | `/admin/elections/{electionID}/actions/close-voting` | `cmd/api/main.go:277` | `electionAdminHandler.CloseVoting` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminElection.ts:159` (live) | - |
| 60 | POST | `/admin/elections/{electionID}/actions/archive` | `cmd/api/main.go:278` | `electionAdminHandler.Archive` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminElection.ts:167` (live) | - |
| 61 | GET | `/admin/elections/{electionID}/phases/` | `cmd/api/main.go:281` | `electionAdminHandler.GetPhases` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminElection.ts:119` (live) | - |
| 62 | PUT | `/admin/elections/{electionID}/phases/` | `cmd/api/main.go:282` | `electionAdminHandler.UpdatePhases` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminElection.ts:126` (live) | - |
| 63 | GET | `/admin/elections/{electionID}/settings/` | `cmd/api/main.go:285` | `electionAdminHandler.GetAllSettings` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminElection.ts:216` (live)<br>`pemira/src/services/publicElection.ts:106` (fallback) | - |
| 64 | GET | `/admin/elections/{electionID}/settings/mode` | `cmd/api/main.go:286` | `electionAdminHandler.GetModeSettings` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminElection.ts:135` (live) | - |
| 65 | PUT | `/admin/elections/{electionID}/settings/mode` | `cmd/api/main.go:287` | `electionAdminHandler.UpdateModeSettings` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminElection.ts:142` (live) | - |
| 66 | GET | `/admin/elections/{electionID}/summary` | `cmd/api/main.go:289` | `electionAdminHandler.GetSummary` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminElection.ts:200` (live)<br>`pemira/src/services/adminElection.ts:208` (fallback) | **SECRECY**: R votes (counts by channel) |
| 67 | GET | `/admin/elections/{electionID}/branding/` | `cmd/api/main.go:291` | `electionAdminHandler.GetBranding` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminBranding.ts:21` (live) | - |
| 68 | GET | `/admin/elections/{electionID}/branding/logo/{slot}` | `cmd/api/main.go:292` | `electionAdminHandler.GetBrandingLogo` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminBranding.ts:26` (live) | - |
| 69 | POST | `/admin/elections/{electionID}/branding/logo/{slot}` | `cmd/api/main.go:293` | `electionAdminHandler.UploadBrandingLogo` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminBranding.ts:44` (live) | - |
| 70 | DELETE | `/admin/elections/{electionID}/branding/logo/{slot}` | `cmd/api/main.go:294` | `electionAdminHandler.DeleteBrandingLogo` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminBranding.ts:66` (live) | - |
| 71 | GET | `/admin/elections/{electionID}/tps/` | `cmd/api/main.go:299` | `tpsHandler.AdminListTPSElection` | JWTAuth>AuthAdminOnly | unused | - | **SECRECY**: R votes (per-TPS totals via GetStats) |
| 72 | POST | `/admin/elections/{electionID}/tps/` | `cmd/api/main.go:300` | `tpsHandler.AdminCreateTPSElection` | JWTAuth>AuthAdminOnly | unused | - | - |
| 73 | GET | `/admin/elections/{electionID}/tps/{tpsID}` | `cmd/api/main.go:301` | `tpsHandler.AdminGetTPSElection` | JWTAuth>AuthAdminOnly | unused | - | **UNREACHABLE in Go** (shadowed by mount at main.go:417); **SECRECY**: R votes (per-TPS totals via GetStats) |
| 74 | PUT | `/admin/elections/{electionID}/tps/{tpsID}` | `cmd/api/main.go:302` | `tpsHandler.AdminUpdateTPSElection` | JWTAuth>AuthAdminOnly | unused | - | **UNREACHABLE in Go** (shadowed by mount at main.go:417) |
| 75 | DELETE | `/admin/elections/{electionID}/tps/{tpsID}` | `cmd/api/main.go:303` | `tpsHandler.AdminDeleteTPSElection` | JWTAuth>AuthAdminOnly | unused | - | **UNREACHABLE in Go** (shadowed by mount at main.go:417) |
| 76 | GET | `/admin/elections/{electionID}/tps/{tpsID}/qr` | `cmd/api/main.go:304` | `tpsHandler.AdminGetQRMetadata` | JWTAuth>AuthAdminOnly | unused | - | **UNREACHABLE in Go** (shadowed by mount at main.go:417) |
| 77 | POST | `/admin/elections/{electionID}/tps/{tpsID}/qr/rotate` | `cmd/api/main.go:305` | `tpsHandler.AdminRotateQR` | JWTAuth>AuthAdminOnly | unused | - | **UNREACHABLE in Go** (shadowed by mount at main.go:417) |
| 78 | GET | `/admin/elections/{electionID}/tps/{tpsID}/qr/print` | `cmd/api/main.go:306` | `tpsHandler.AdminGetQRPrint` | JWTAuth>AuthAdminOnly | unused | - | **UNREACHABLE in Go** (shadowed by mount at main.go:417) |
| 79 | GET | `/admin/elections/{electionID}/tps/{tpsID}/operators` | `cmd/api/main.go:307` | `tpsHandler.AdminListOperators` | JWTAuth>AuthAdminOnly | alias | - | **UNREACHABLE duplicate** (the main.go:430-434 copy answers) |
| 80 | POST | `/admin/elections/{electionID}/tps/{tpsID}/operators` | `cmd/api/main.go:308` | `tpsHandler.AdminCreateOperator` | JWTAuth>AuthAdminOnly | alias | - | **UNREACHABLE duplicate** (the main.go:430-434 copy answers) |
| 81 | DELETE | `/admin/elections/{electionID}/tps/{tpsID}/operators/{userID}` | `cmd/api/main.go:309` | `tpsHandler.AdminDeleteOperator` | JWTAuth>AuthAdminOnly | alias | - | **UNREACHABLE duplicate** (the main.go:430-434 copy answers) |
| 82 | GET | `/admin/elections/{electionID}/tps/{tpsID}/allocation` | `cmd/api/main.go:310` | `tpsAdminHandler.Allocation` | JWTAuth>AuthAdminOnly | alias | - | **UNREACHABLE duplicate** (the main.go:430-434 copy answers) |
| 83 | GET | `/admin/elections/{electionID}/tps/{tpsID}/activity` | `cmd/api/main.go:311` | `tpsAdminHandler.Activity` | JWTAuth>AuthAdminOnly | alias | - | **UNREACHABLE duplicate** (the main.go:430-434 copy answers) |
| 84 | GET | `/admin/elections/{electionID}/candidates/` | `cmd/api/main.go:320` | `candidateAdminHandler.List` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminCandidates.ts:304` (live)<br>`pemira/src/services/adminCandidates.ts:317` (live)<br>`pemira/src/services/publicCandidates.ts:69` (fallback) | **SECRECY**: R votes (per-candidate totals) |
| 85 | POST | `/admin/elections/{electionID}/candidates/` | `cmd/api/main.go:321` | `candidateAdminHandler.Create` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminCandidates.ts:327` (live) | **SECRECY**: R votes (per-candidate totals in response) |
| 86 | GET | `/admin/elections/{electionID}/candidates/{candidateID}` | `cmd/api/main.go:322` | `candidateAdminHandler.Detail` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminCandidates.ts:351` (live)<br>`pemira/src/services/publicCandidates.ts:93` (fallback) | **SECRECY**: R votes (per-candidate totals) |
| 87 | PUT | `/admin/elections/{electionID}/candidates/{candidateID}` | `cmd/api/main.go:323` | `candidateAdminHandler.Update` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminCandidates.ts:342` (live) | **SECRECY**: R votes (per-candidate totals in response) |
| 88 | DELETE | `/admin/elections/{electionID}/candidates/{candidateID}` | `cmd/api/main.go:324` | `candidateAdminHandler.Delete` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminCandidates.ts:359` (live) | - |
| 89 | POST | `/admin/elections/{electionID}/candidates/{candidateID}/publish` | `cmd/api/main.go:325` | `candidateAdminHandler.Publish` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminCandidates.ts:124` (live) | - |
| 90 | POST | `/admin/elections/{electionID}/candidates/{candidateID}/unpublish` | `cmd/api/main.go:326` | `candidateAdminHandler.Unpublish` | JWTAuth>AuthAdminOnly | unused | `pemira/src/services/adminCandidates.ts:139` (dead) | - |
| 91 | POST | `/admin/elections/{electionID}/candidates/{candidateID}/qr/generate` | `cmd/api/main.go:327` | `candidateAdminHandler.GenerateQRCode` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminCandidates.ts:154` (live) | - |
| 92 | POST | `/admin/elections/{electionID}/voters/import` | `cmd/api/main.go:331` | `dptHandler.Import` | JWTAuth>AuthAdminOnly | unused | `pemira/src/services/adminDpt.ts:509` (dead)<br>`pemira/src/services/adminElectionVoters.ts:198` (dead) | **>4MB**: REQ multipart CSV up to 10 MB (dpt/http_handler.go:41) |
| 93 | GET | `/admin/elections/{electionID}/voters/` | `cmd/api/main.go:333` | `electionVoterHandler.AdminList` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminDpt.ts:348` (live)<br>`pemira/src/services/adminDpt.ts:372` (live)<br>`pemira/src/services/adminElectionVoters.ts:142` (dead) | - |
| 94 | POST | `/admin/elections/{electionID}/voters/` | `cmd/api/main.go:334` | `electionVoterHandler.AdminUpsert` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminDpt.ts:486` (live)<br>`pemira/src/services/adminElectionVoters.ts:121` (dead) | - |
| 95 | GET | `/admin/elections/{electionID}/voters/lookup` | `cmd/api/main.go:335` | `electionVoterHandler.AdminLookup` | JWTAuth>AuthAdminOnly | unused | `pemira/src/services/adminDpt.ts:470` (dead)<br>`pemira/src/services/adminElectionVoters.ts:104` (dead) | - |
| 96 | PATCH | `/admin/elections/{electionID}/voters/{voterID}` | `cmd/api/main.go:336` | `electionVoterHandler.AdminPatch` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminDpt.ts:445` (live)<br>`pemira/src/services/adminElectionVoters.ts:160` (live) | - |
| 97 | POST | `/admin/elections/{electionID}/voters/{voterID}/blacklist` | `cmd/api/main.go:337` | `electionVoterHandler.AdminBlacklist` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminElectionVoters.ts:252` (live) | **SECRECY**: R voter_status.vote_token_hash, D votes by token_hash, W hash=NULL |
| 98 | POST | `/admin/elections/{electionID}/voters/{voterID}/unblacklist` | `cmd/api/main.go:338` | `electionVoterHandler.AdminUnblacklist` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminElectionVoters.ts:271` (live) | - |
| 99 | GET | `/admin/elections/{electionID}/voters/export` | `cmd/api/main.go:339` | `electionVoterHandler.ExportToExcel` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminDpt.ts:536` (live)<br>`pemira/src/services/adminElectionVoters.ts:227` (dead) | **>4MB**: RESP XLSX up to 10,000 voters with embedded signature images (electionvoter/export.go:42-45,136-150) |
| 100 | GET | `/admin/elections/{electionID}/voters/{voterID}` | `cmd/api/main.go:340` | `dptHandler.Get` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminDpt.ts:391` (live) | - |
| 101 | PUT | `/admin/elections/{electionID}/voters/{voterID}` | `cmd/api/main.go:341` | `dptHandler.Update` | JWTAuth>AuthAdminOnly | unused | - | - |
| 102 | DELETE | `/admin/elections/{electionID}/voters/{voterID}` | `cmd/api/main.go:342` | `dptHandler.Delete` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminDpt.ts:455` (live) | - |
| 103 | GET | `/admin/elections/{electionID}/analytics/dashboard` | `internal/analytics/handler.go:51` | `h.GetDashboardCharts` | JWTAuth>AuthAdminOnly | unused | - | **SECRECY**: R votes; joins votes-voter via vote_tokens/voter_status.vote_token_hash (sql 05, 07) |
| 104 | GET | `/admin/elections/{electionID}/analytics/timeline/votes` | `internal/analytics/handler.go:54` | `h.GetHourlyVotesByChannel` | JWTAuth>AuthAdminOnly | unused | - | **SECRECY**: R votes |
| 105 | GET | `/admin/elections/{electionID}/analytics/timeline/candidates` | `internal/analytics/handler.go:57` | `h.GetHourlyVotesByCandidate` | JWTAuth>AuthAdminOnly | unused | - | **SECRECY**: R votes |
| 106 | GET | `/admin/elections/{electionID}/analytics/timeline/turnout` | `internal/analytics/handler.go:60` | `h.GetTurnoutTimeline` | JWTAuth>AuthAdminOnly | unused | - | **SECRECY**: R votes |
| 107 | GET | `/admin/elections/{electionID}/analytics/heatmap/faculty-candidate` | `internal/analytics/handler.go:63` | `h.GetFacultyCandidateHeatmap` | JWTAuth>AuthAdminOnly | unused | - | **SECRECY**: R votes JOIN vote_tokens/voter_status.vote_token_hash (sql 05) |
| 108 | GET | `/admin/elections/{electionID}/analytics/cohort-breakdown` | `internal/analytics/handler.go:66` | `h.GetCohortCandidateVotes` | JWTAuth>AuthAdminOnly | unused | - | **SECRECY**: R votes JOIN vote_tokens/voter_status.vote_token_hash (sql 07) |
| 109 | GET | `/admin/elections/{electionID}/analytics/peak-hours` | `internal/analytics/handler.go:69` | `h.GetPeakHours` | JWTAuth>AuthAdminOnly | unused | - | **SECRECY**: R votes |
| 110 | GET | `/admin/elections/{electionID}/analytics/voting-velocity` | `internal/analytics/handler.go:72` | `h.GetVotingVelocity` | JWTAuth>AuthAdminOnly | unused | - | **SECRECY**: R votes (gaps between consecutive cast_at) |
| 111 | GET | `/admin/elections/{electionID}/analytics/by-faculty` | `internal/analytics/handler.go:74` | `h.GetFacultyParticipation` | JWTAuth>AuthAdminOnly | unused | - | - |
| 112 | GET | `/admin/elections/{electionID}/tps/monitor` | `cmd/api/main.go:351` | `tpsAdminHandler.Monitor` | JWTAuth>AuthAdminOnly | unused | - | **UNREACHABLE in Go** (shadowed by mount at main.go:417); **SECRECY**: R votes (incl. votes.created_at, admin_repository_pgx.go:582) |
| 113 | POST | `/admin/candidates/{candidateID}/media/profile` | `cmd/api/main.go:356` | `candidateAdminHandler.UploadProfileMedia` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminCandidateMedia.ts:34` (live) | near-4MB: REQ file <= 3 MB (+512 KB form) |
| 114 | GET | `/admin/candidates/{candidateID}/media/profile` | `cmd/api/main.go:357` | `candidateAdminHandler.GetProfileMedia` | JWTAuth>AuthAdminOnly | unused | `pemira/src/services/adminCandidateMedia.ts:9` (dead) | - |
| 115 | DELETE | `/admin/candidates/{candidateID}/media/profile` | `cmd/api/main.go:358` | `candidateAdminHandler.DeleteProfileMedia` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminCandidateMedia.ts:47` (live) | - |
| 116 | POST | `/admin/candidates/{candidateID}/media` | `cmd/api/main.go:359` | `candidateAdminHandler.UploadMedia` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminCandidateMedia.ts:67` (live) | near-4MB: REQ file <= 3 MB (+512 KB form) (candidate/admin_http_handler.go:671) |
| 117 | GET | `/admin/candidates/{candidateID}/media/{mediaID}` | `cmd/api/main.go:360` | `candidateAdminHandler.GetMedia` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminCandidateMedia.ts:80` (live) | near-4MB: RESP bytea <= 3 MB |
| 118 | DELETE | `/admin/candidates/{candidateID}/media/{mediaID}` | `cmd/api/main.go:361` | `candidateAdminHandler.DeleteMedia` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminCandidateMedia.ts:90` (live) | - |
| 119 | GET | `/admin/voters/` | `cmd/api/main.go:366` | `dptHandler.ListAll` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminDpt.ts:354` (fallback) | **>4MB**: RESP `limit` query has no upper cap (dpt/http_handler.go:145) |
| 120 | GET | `/admin/users/` | `cmd/api/main.go:371` | `adminUserHandler.List` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminUsers.ts:80` (live) | - |
| 121 | POST | `/admin/users/` | `cmd/api/main.go:372` | `adminUserHandler.Create` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminUsers.ts:92` (live) | - |
| 122 | GET | `/admin/users/{userID}` | `cmd/api/main.go:373` | `adminUserHandler.Detail` | JWTAuth>AuthAdminOnly | unused | `pemira/src/services/adminUsers.ts:105` (dead) | - |
| 123 | PATCH | `/admin/users/{userID}` | `cmd/api/main.go:374` | `adminUserHandler.Update` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminUsers.ts:118` (live) | - |
| 124 | POST | `/admin/users/{userID}/reset-password` | `cmd/api/main.go:375` | `adminUserHandler.ResetPassword` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminUsers.ts:135` (live) | - |
| 125 | POST | `/admin/users/{userID}/activate` | `cmd/api/main.go:376` | `adminUserHandler.Activate` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminUsers.ts:147` (live) | - |
| 126 | POST | `/admin/users/{userID}/deactivate` | `cmd/api/main.go:377` | `adminUserHandler.Deactivate` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminUsers.ts:159` (live) | - |
| 127 | DELETE | `/admin/users/{userID}` | `cmd/api/main.go:378` | `adminUserHandler.Delete` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminUsers.ts:171` (live) | - |
| 128 | GET | `/admin/settings/` | `cmd/api/main.go:383` | `settingsHandler.GetSettings` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminSettings.ts:33` (live) | - |
| 129 | GET | `/admin/settings/active-election` | `cmd/api/main.go:384` | `settingsHandler.GetActiveElection` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminSettings.ts:38` (live) | - |
| 130 | PUT | `/admin/settings/active-election` | `cmd/api/main.go:385` | `settingsHandler.UpdateActiveElection` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminSettings.ts:46` (live) | - |
| 131 | GET | `/admin/monitoring/summary` | `internal/monitoring/http_handler.go:21` | `h.GetSummary` | JWTAuth>AuthAdminOnly | unused | - | **SECRECY**: R votes (live count snapshot) |
| 132 | GET | `/admin/monitoring/live-count/{electionID}` | `internal/monitoring/http_handler.go:22` | `h.GetLiveCount` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminMonitoring.ts:34` (live) | **SECRECY**: R votes (per candidate, per TPS) |
| 133 | GET | `/admin/monitoring/participation/{electionID}` | `internal/monitoring/http_handler.go:23` | `h.GetParticipation` | JWTAuth>AuthAdminOnly | unused | - | - |
| 134 | GET | `/admin/tps/` | `cmd/api/main.go:393` | `tpsAdminHandler.List` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminTps.ts:103` (live) | - |
| 135 | POST | `/admin/tps/` | `cmd/api/main.go:394` | `tpsAdminHandler.Create` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminTps.ts:123` (live) | - |
| 136 | GET | `/admin/tps/{tpsID}` | `cmd/api/main.go:395` | `tpsAdminHandler.Get` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminTps.ts:113` (live) | - |
| 137 | PUT | `/admin/tps/{tpsID}` | `cmd/api/main.go:396` | `tpsAdminHandler.Update` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminTps.ts:133` (live) | - |
| 138 | DELETE | `/admin/tps/{tpsID}` | `cmd/api/main.go:397` | `tpsAdminHandler.Delete` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminTps.ts:138` (live) | - |
| 139 | GET | `/admin/tps/{tpsID}/qr` | `cmd/api/main.go:400` | `tpsAdminHandler.GetQRMetadata` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminTps.ts:142` (live) | - |
| 140 | POST | `/admin/tps/{tpsID}/qr/rotate` | `cmd/api/main.go:401` | `tpsAdminHandler.RotateQR` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminTps.ts:152` (live) | - |
| 141 | GET | `/admin/tps/{tpsID}/qr/print` | `cmd/api/main.go:402` | `tpsAdminHandler.GetQRForPrint` | JWTAuth>AuthAdminOnly | used | `pemira/src/services/adminTps.ts:162` (live) | - |
| 142 | GET | `/admin/tps/{tpsID}/operators` | `cmd/api/main.go:405` | `tpsAdminHandler.ListOperators` | JWTAuth>AuthAdminOnly | unused | `pemira/src/services/adminTps.ts:168` (cond) | - |
| 143 | POST | `/admin/tps/{tpsID}/operators` | `cmd/api/main.go:406` | `tpsAdminHandler.CreateOperator` | JWTAuth>AuthAdminOnly | unused | `pemira/src/services/adminTps.ts:181` (cond) | - |
| 144 | DELETE | `/admin/tps/{tpsID}/operators/{userID}` | `cmd/api/main.go:407` | `tpsAdminHandler.RemoveOperator` | JWTAuth>AuthAdminOnly | unused | `pemira/src/services/adminTps.ts:196` (cond) | - |
| 145 | GET | `/admin/tps/{tpsID}/allocation` | `cmd/api/main.go:410` | `tpsAdminHandler.Allocation` | JWTAuth>AuthAdminOnly | alias | `pemira/src/services/adminTps.ts:201` (cond) | - |
| 146 | GET | `/admin/tps/{tpsID}/activity` | `cmd/api/main.go:411` | `tpsAdminHandler.Activity` | JWTAuth>AuthAdminOnly | alias | `pemira/src/services/adminTps.ts:222` (cond) | - |
| 147 | GET | `/admin/elections/{electionID}/tps/{tpsID}/dashboard` | `cmd/api/main.go:419` | `tpsPanelHandler.Dashboard` | JWTAuth>AuthAdminOrTPSOperator | used | `pemira/src/services/tpsPanel.ts:66` (live) | **SECRECY**: R votes (per-TPS totals, last cast_at) |
| 148 | GET | `/admin/elections/{electionID}/tps/{tpsID}/stats` | `cmd/api/main.go:420` | `tpsPanelHandler.Stats` | JWTAuth>AuthAdminOrTPSOperator | unused | - | **SECRECY**: R votes (same as Dashboard) |
| 149 | GET | `/admin/elections/{electionID}/tps/{tpsID}/status` | `cmd/api/main.go:421` | `tpsPanelHandler.Status` | JWTAuth>AuthAdminOrTPSOperator | unused | `pemira/src/services/tpsPanel.ts:166` (dead) | - |
| 150 | GET | `/admin/elections/{electionID}/tps/{tpsID}/checkins` | `cmd/api/main.go:422` | `tpsPanelHandler.ListCheckins` | JWTAuth>AuthAdminOrTPSOperator | used | `pemira/src/services/tpsPanel.ts:84` (live) | - |
| 151 | GET | `/admin/elections/{electionID}/tps/{tpsID}/checkins/{checkinId}` | `cmd/api/main.go:423` | `tpsPanelHandler.GetCheckin` | JWTAuth>AuthAdminOrTPSOperator | unused | `pemira/src/services/tpsPanel.ts:177` (dead) | - |
| 152 | POST | `/admin/elections/{electionID}/tps/{tpsID}/checkin/scan` | `cmd/api/main.go:424` | `tpsPanelHandler.ScanCheckin` | JWTAuth>AuthAdminOrTPSOperator | used | `pemira/src/services/tpsPanel.ts:128` (live) | - |
| 153 | POST | `/admin/elections/{electionID}/tps/{tpsID}/checkin/manual` | `cmd/api/main.go:425` | `tpsPanelHandler.ManualCheckin` | JWTAuth>AuthAdminOrTPSOperator | used | `pemira/src/services/tpsPanel.ts:128` (live) | - |
| 154 | GET | `/admin/elections/{electionID}/tps/{tpsID}/stats/timeline` | `cmd/api/main.go:426` | `tpsPanelHandler.Timeline` | JWTAuth>AuthAdminOrTPSOperator | used | `pemira/src/services/tpsPanel.ts:102` (live) | **SECRECY**: R votes (hourly per TPS) |
| 155 | GET | `/admin/elections/{electionID}/tps/{tpsID}/logs` | `cmd/api/main.go:427` | `tpsPanelHandler.Logs` | JWTAuth>AuthAdminOrTPSOperator | unused | `pemira/src/services/tpsPanel.ts:111` (dead) | - |
| 156 | GET | `/admin/elections/{electionID}/tps/{tpsID}/operators` | `cmd/api/main.go:430` | `tpsHandler.AdminListOperators` | JWTAuth>AuthAdminOrTPSOperator>AuthAdminOnly | used | `pemira/src/services/adminTps.ts:168` (live) | - |
| 157 | POST | `/admin/elections/{electionID}/tps/{tpsID}/operators` | `cmd/api/main.go:431` | `tpsHandler.AdminCreateOperator` | JWTAuth>AuthAdminOrTPSOperator>AuthAdminOnly | used | `pemira/src/services/adminTps.ts:181` (live) | - |
| 158 | DELETE | `/admin/elections/{electionID}/tps/{tpsID}/operators/{userID}` | `cmd/api/main.go:432` | `tpsHandler.AdminDeleteOperator` | JWTAuth>AuthAdminOrTPSOperator>AuthAdminOnly | used | `pemira/src/services/adminTps.ts:196` (live) | - |
| 159 | GET | `/admin/elections/{electionID}/tps/{tpsID}/allocation` | `cmd/api/main.go:433` | `tpsAdminHandler.Allocation` | JWTAuth>AuthAdminOrTPSOperator>AuthAdminOnly | used | `pemira/src/services/adminTps.ts:201` (live) | - |
| 160 | GET | `/admin/elections/{electionID}/tps/{tpsID}/activity` | `cmd/api/main.go:434` | `tpsAdminHandler.Activity` | JWTAuth>AuthAdminOrTPSOperator>AuthAdminOnly | used | `pemira/src/services/adminTps.ts:222` (live) | - |
| 161 | POST | `/tps/{tpsID}/checkins/{checkinID}/scan-candidate` | `cmd/api/main.go:439` | `votingHandler.ScanTPSCandidate` | JWTAuth>AuthTPSOperatorOnly | unused | - | **SECRECY**: W tps_ballot_scans, votes, voter_status.vote_token_hash |
| 162 | POST | `/tps/{tpsID}/checkins` | `cmd/api/main.go:440` | `tpsPanelHandler.CreateCheckinSimple` | JWTAuth>AuthTPSOperatorOnly | unused | - | - |

### Frontend call table (every request variant -> Go route)

| Call site | Method | Path sent | Reach | Go route (probe match) | Registered at | Note |
|---|---|---|---|---|---|---|
| `pemira/src/hooks/useAdminAuth.tsx:60` | GET | `/auth/me` | live | `/auth/me` | `cmd/api/main.go:228` | admin session check |
| `pemira/src/hooks/useAdminAuth.tsx:81` | POST | `/auth/login` | live | `/auth/login` | `cmd/api/main.go:206` | admin login (also TPS operators) |
| `pemira/src/hooks/useAdminAuth.tsx:109` | POST | `/auth/logout` | live | `/auth/logout` | `cmd/api/main.go:229` | - |
| `pemira/src/pages/VotingOnline.tsx:218` | POST | `/voting/online/cast` | live | `/voting/online/cast` | `cmd/api/main.go:253` | - |
| `pemira/src/pages/VotingOnline.tsx:273` | POST | `/voting/online/signature` | live | `/voting/online/signature` | `cmd/api/main.go:254` | base64 signature JSON |
| `pemira/src/services/adminBranding.ts:21` | GET | `/admin/elections/{electionID}/branding` | live | `/admin/elections/{electionID}/branding` | `cmd/api/main.go:291` | - |
| `pemira/src/services/adminBranding.ts:26` | GET | `/admin/elections/{electionID}/branding/logo/{slot}` | live | `/admin/elections/{electionID}/branding/logo/{slot}` | `cmd/api/main.go:292` | raw fetch, redirect:follow, uses response.url as <img> src |
| `pemira/src/services/adminBranding.ts:44` | POST | `/admin/elections/{electionID}/branding/logo/{slot}` | live | `/admin/elections/{electionID}/branding/logo/{slot}` | `cmd/api/main.go:293` | raw fetch, multipart file |
| `pemira/src/services/adminBranding.ts:66` | DELETE | `/admin/elections/{electionID}/branding/logo/{slot}` | live | `/admin/elections/{electionID}/branding/logo/{slot}` | `cmd/api/main.go:294` | raw fetch |
| `pemira/src/services/adminCandidateMedia.ts:9` | GET | `/admin/candidates/{candidateID}/media/profile` | dead | `/admin/candidates/{candidateID}/media/profile` | `cmd/api/main.go:357` | raw fetch |
| `pemira/src/services/adminCandidateMedia.ts:20` | GET | `/elections/{electionID}/candidates/{candidateID}/media/profile` | dead | `/elections/{electionID}/candidates/{candidateID}/media/profile` | `cmd/api/main.go:220` | raw fetch, ?t= cache-buster, rebuilds base URL |
| `pemira/src/services/adminCandidateMedia.ts:34` | POST | `/admin/candidates/{candidateID}/media/profile` | live | `/admin/candidates/{candidateID}/media/profile` | `cmd/api/main.go:356` | raw fetch, multipart |
| `pemira/src/services/adminCandidateMedia.ts:47` | DELETE | `/admin/candidates/{candidateID}/media/profile` | live | `/admin/candidates/{candidateID}/media/profile` | `cmd/api/main.go:358` | raw fetch |
| `pemira/src/services/adminCandidateMedia.ts:67` | POST | `/admin/candidates/{candidateID}/media` | live | `/admin/candidates/{candidateID}/media` | `cmd/api/main.go:359` | raw fetch, multipart |
| `pemira/src/services/adminCandidateMedia.ts:80` | GET | `/admin/candidates/{candidateID}/media/{mediaID}` | live | `/admin/candidates/{candidateID}/media/{mediaID}` | `cmd/api/main.go:360` | raw fetch, blob |
| `pemira/src/services/adminCandidateMedia.ts:90` | DELETE | `/admin/candidates/{candidateID}/media/{mediaID}` | live | `/admin/candidates/{candidateID}/media/{mediaID}` | `cmd/api/main.go:361` | raw fetch |
| `pemira/src/services/adminCandidates.ts:124` | POST | `/admin/elections/{electionID}/candidates/{candidateID}/publish` | live | `/admin/elections/{electionID}/candidates/{candidateID}/publish` | `cmd/api/main.go:325` | - |
| `pemira/src/services/adminCandidates.ts:139` | POST | `/admin/elections/{electionID}/candidates/{candidateID}/unpublish` | dead | `/admin/elections/{electionID}/candidates/{candidateID}/unpublish` | `cmd/api/main.go:326` | - |
| `pemira/src/services/adminCandidates.ts:154` | POST | `/admin/elections/{electionID}/candidates/{candidateID}/qr/generate` | live | `/admin/elections/{electionID}/candidates/{candidateID}/qr/generate` | `cmd/api/main.go:327` | - |
| `pemira/src/services/adminCandidates.ts:304` | GET | `/admin/elections/{electionID}/candidates` | live | `/admin/elections/{electionID}/candidates` | `cmd/api/main.go:320` | ?page=1&limit=50 |
| `pemira/src/services/adminCandidates.ts:317` | GET | `/admin/elections/{electionID}/candidates` | live | `/admin/elections/{electionID}/candidates` | `cmd/api/main.go:320` | ?page=N&limit=50 |
| `pemira/src/services/adminCandidates.ts:327` | POST | `/admin/elections/{electionID}/candidates` | live | `/admin/elections/{electionID}/candidates` | `cmd/api/main.go:321` | - |
| `pemira/src/services/adminCandidates.ts:342` | PUT | `/admin/elections/{electionID}/candidates/{candidateID}` | live | `/admin/elections/{electionID}/candidates/{candidateID}` | `cmd/api/main.go:323` | - |
| `pemira/src/services/adminCandidates.ts:351` | GET | `/admin/elections/{electionID}/candidates/{candidateID}` | live | `/admin/elections/{electionID}/candidates/{candidateID}` | `cmd/api/main.go:322` | - |
| `pemira/src/services/adminCandidates.ts:359` | DELETE | `/admin/elections/{electionID}/candidates/{candidateID}` | live | `/admin/elections/{electionID}/candidates/{candidateID}` | `cmd/api/main.go:324` | - |
| `pemira/src/services/adminDpt.ts:348` | GET | `/admin/elections/{electionID}/voters` | live | `/admin/elections/{electionID}/voters` | `cmd/api/main.go:333` | ?<filters>&_t= |
| `pemira/src/services/adminDpt.ts:354` | GET | `/admin/voters` | fallback | `/admin/voters` | `cmd/api/main.go:366` | on 404/500 of :348 |
| `pemira/src/services/adminDpt.ts:372` | GET | `/admin/elections/{electionID}/voters` | live | `/admin/elections/{electionID}/voters` | `cmd/api/main.go:333` | ?per_page=1&page=1&voter_id=&_t= (synthetic voter_X ids) |
| `pemira/src/services/adminDpt.ts:381` | GET | `/admin/voters/{voterID}` | fallback | **BROKEN: no route** (chi 404) | - | after :372 finds nothing |
| `pemira/src/services/adminDpt.ts:391` | GET | `/admin/elections/{electionID}/voters/{voterID}` | live | `/admin/elections/{electionID}/voters/{voterID}` | `cmd/api/main.go:340` | ?_t= |
| `pemira/src/services/adminDpt.ts:445` | PATCH | `/admin/elections/{electionID}/voters/{voterID}` | live | `/admin/elections/{electionID}/voters/{voterID}` | `cmd/api/main.go:336` | - |
| `pemira/src/services/adminDpt.ts:455` | DELETE | `/admin/elections/{electionID}/voters/{voterID}` | live | `/admin/elections/{electionID}/voters/{voterID}` | `cmd/api/main.go:342` | - |
| `pemira/src/services/adminDpt.ts:470` | GET | `/admin/elections/{electionID}/voters/lookup` | dead | `/admin/elections/{electionID}/voters/lookup` | `cmd/api/main.go:335` | ?nim= |
| `pemira/src/services/adminDpt.ts:486` | POST | `/admin/elections/{electionID}/voters` | live | `/admin/elections/{electionID}/voters` | `cmd/api/main.go:334` | - |
| `pemira/src/services/adminDpt.ts:509` | POST | `/admin/elections/{electionID}/voters/import` | dead | `/admin/elections/{electionID}/voters/import` | `cmd/api/main.go:331` | raw fetch, multipart CSV |
| `pemira/src/services/adminDpt.ts:536` | GET | `/admin/elections/{electionID}/voters/export` | live | `/admin/elections/{electionID}/voters/export` | `cmd/api/main.go:339` | raw fetch, blob (XLSX) |
| `pemira/src/services/adminElection.ts:103` | GET | `/admin/elections/{electionID}` | live | `/admin/elections/{electionID}` | `cmd/api/main.go:270` | - |
| `pemira/src/services/adminElection.ts:110` | PATCH | `/admin/elections/{electionID}` | live | `/admin/elections/{electionID}` | `cmd/api/main.go:272` | - |
| `pemira/src/services/adminElection.ts:119` | GET | `/admin/elections/{electionID}/phases` | live | `/admin/elections/{electionID}/phases` | `cmd/api/main.go:281` | - |
| `pemira/src/services/adminElection.ts:126` | PUT | `/admin/elections/{electionID}/phases` | live | `/admin/elections/{electionID}/phases` | `cmd/api/main.go:282` | - |
| `pemira/src/services/adminElection.ts:135` | GET | `/admin/elections/{electionID}/settings/mode` | live | `/admin/elections/{electionID}/settings/mode` | `cmd/api/main.go:286` | - |
| `pemira/src/services/adminElection.ts:142` | PUT | `/admin/elections/{electionID}/settings/mode` | live | `/admin/elections/{electionID}/settings/mode` | `cmd/api/main.go:287` | - |
| `pemira/src/services/adminElection.ts:151` | POST | `/admin/elections/{electionID}/actions/open-voting` | live | `/admin/elections/{electionID}/actions/open-voting` | `cmd/api/main.go:276` | - |
| `pemira/src/services/adminElection.ts:159` | POST | `/admin/elections/{electionID}/actions/close-voting` | live | `/admin/elections/{electionID}/actions/close-voting` | `cmd/api/main.go:277` | - |
| `pemira/src/services/adminElection.ts:167` | POST | `/admin/elections/{electionID}/actions/archive` | live | `/admin/elections/{electionID}/actions/archive` | `cmd/api/main.go:278` | - |
| `pemira/src/services/adminElection.ts:200` | GET | `/admin/elections/{electionID}/summary` | live | `/admin/elections/{electionID}/summary` | `cmd/api/main.go:289` | - |
| `pemira/src/services/adminElection.ts:208` | GET | `/admin/elections/{electionID}/summary` | fallback | `/admin/elections/{electionID}/summary` | `cmd/api/main.go:289` | identical retry of :200 |
| `pemira/src/services/adminElection.ts:216` | GET | `/admin/elections/{electionID}/settings` | live | `/admin/elections/{electionID}/settings` | `cmd/api/main.go:285` | - |
| `pemira/src/services/adminElection.ts:226` | GET | `/admin/elections` | live | `/admin/elections` | `cmd/api/main.go:268` | - |
| `pemira/src/services/adminElection.ts:246` | POST | `/admin/elections` | live | `/admin/elections` | `cmd/api/main.go:269` | - |
| `pemira/src/services/adminElectionVoters.ts:104` | GET | `/admin/elections/{electionID}/voters/lookup` | dead | `/admin/elections/{electionID}/voters/lookup` | `cmd/api/main.go:335` | ?nim= |
| `pemira/src/services/adminElectionVoters.ts:121` | POST | `/admin/elections/{electionID}/voters` | dead | `/admin/elections/{electionID}/voters` | `cmd/api/main.go:334` | - |
| `pemira/src/services/adminElectionVoters.ts:142` | GET | `/admin/elections/{electionID}/voters` | dead | `/admin/elections/{electionID}/voters` | `cmd/api/main.go:333` | - |
| `pemira/src/services/adminElectionVoters.ts:160` | PATCH | `/admin/elections/{electionID}/voters/{voterID}` | live | `/admin/elections/{electionID}/voters/{voterID}` | `cmd/api/main.go:336` | - |
| `pemira/src/services/adminElectionVoters.ts:198` | POST | `/admin/elections/{electionID}/voters/import` | dead | `/admin/elections/{electionID}/voters/import` | `cmd/api/main.go:331` | raw fetch, multipart CSV |
| `pemira/src/services/adminElectionVoters.ts:227` | GET | `/admin/elections/{electionID}/voters/export` | dead | `/admin/elections/{electionID}/voters/export` | `cmd/api/main.go:339` | raw fetch |
| `pemira/src/services/adminElectionVoters.ts:252` | POST | `/admin/elections/{electionID}/voters/{voterID}/blacklist` | live | `/admin/elections/{electionID}/voters/{voterID}/blacklist` | `cmd/api/main.go:337` | - |
| `pemira/src/services/adminElectionVoters.ts:271` | POST | `/admin/elections/{electionID}/voters/{voterID}/unblacklist` | live | `/admin/elections/{electionID}/voters/{voterID}/unblacklist` | `cmd/api/main.go:338` | - |
| `pemira/src/services/adminMonitoring.ts:34` | GET | `/admin/monitoring/live-count/{electionID}` | live | `/admin/monitoring/live-count/{electionID}` | `internal/monitoring/http_handler.go:22` | polled |
| `pemira/src/services/adminSettings.ts:33` | GET | `/admin/settings` | live | `/admin/settings` | `cmd/api/main.go:383` | - |
| `pemira/src/services/adminSettings.ts:38` | GET | `/admin/settings/active-election` | live | `/admin/settings/active-election` | `cmd/api/main.go:384` | - |
| `pemira/src/services/adminSettings.ts:46` | PUT | `/admin/settings/active-election` | live | `/admin/settings/active-election` | `cmd/api/main.go:385` | - |
| `pemira/src/services/adminTps.ts:103` | GET | `/admin/tps` | live | `/admin/tps` | `cmd/api/main.go:393` | ?election_id= |
| `pemira/src/services/adminTps.ts:113` | GET | `/admin/tps/{tpsID}` | live | `/admin/tps/{tpsID}` | `cmd/api/main.go:395` | ?election_id= |
| `pemira/src/services/adminTps.ts:123` | POST | `/admin/tps` | live | `/admin/tps` | `cmd/api/main.go:394` | - |
| `pemira/src/services/adminTps.ts:133` | PUT | `/admin/tps/{tpsID}` | live | `/admin/tps/{tpsID}` | `cmd/api/main.go:396` | ?election_id= |
| `pemira/src/services/adminTps.ts:138` | DELETE | `/admin/tps/{tpsID}` | live | `/admin/tps/{tpsID}` | `cmd/api/main.go:397` | ?election_id= |
| `pemira/src/services/adminTps.ts:142` | GET | `/admin/tps/{tpsID}/qr` | live | `/admin/tps/{tpsID}/qr` | `cmd/api/main.go:400` | - |
| `pemira/src/services/adminTps.ts:152` | POST | `/admin/tps/{tpsID}/qr/rotate` | live | `/admin/tps/{tpsID}/qr/rotate` | `cmd/api/main.go:401` | - |
| `pemira/src/services/adminTps.ts:162` | GET | `/admin/tps/{tpsID}/qr/print` | live | `/admin/tps/{tpsID}/qr/print` | `cmd/api/main.go:402` | - |
| `pemira/src/services/adminTps.ts:168` | GET | `/admin/elections/{electionID}/tps/{tpsID}/operators` | live | `/admin/elections/{electionID}/tps/{tpsID}/operators` | `cmd/api/main.go:430` | - |
| `pemira/src/services/adminTps.ts:168` | GET | `/admin/tps/{tpsID}/operators` | cond | `/admin/tps/{tpsID}/operators` | `cmd/api/main.go:405` | electionId falsy |
| `pemira/src/services/adminTps.ts:181` | POST | `/admin/elections/{electionID}/tps/{tpsID}/operators` | live | `/admin/elections/{electionID}/tps/{tpsID}/operators` | `cmd/api/main.go:431` | - |
| `pemira/src/services/adminTps.ts:181` | POST | `/admin/tps/{tpsID}/operators` | cond | `/admin/tps/{tpsID}/operators` | `cmd/api/main.go:406` | electionId falsy |
| `pemira/src/services/adminTps.ts:196` | DELETE | `/admin/elections/{electionID}/tps/{tpsID}/operators/{userID}` | live | `/admin/elections/{electionID}/tps/{tpsID}/operators/{userID}` | `cmd/api/main.go:432` | - |
| `pemira/src/services/adminTps.ts:196` | DELETE | `/admin/tps/{tpsID}/operators/{userID}` | cond | `/admin/tps/{tpsID}/operators/{userID}` | `cmd/api/main.go:407` | electionId falsy |
| `pemira/src/services/adminTps.ts:201` | GET | `/admin/elections/{electionID}/tps/{tpsID}/allocation` | live | `/admin/elections/{electionID}/tps/{tpsID}/allocation` | `cmd/api/main.go:433` | - |
| `pemira/src/services/adminTps.ts:201` | GET | `/admin/tps/{tpsID}/allocation` | cond | `/admin/tps/{tpsID}/allocation` | `cmd/api/main.go:410` | electionId falsy |
| `pemira/src/services/adminTps.ts:222` | GET | `/admin/elections/{electionID}/tps/{tpsID}/activity` | live | `/admin/elections/{electionID}/tps/{tpsID}/activity` | `cmd/api/main.go:434` | - |
| `pemira/src/services/adminTps.ts:222` | GET | `/admin/tps/{tpsID}/activity` | cond | `/admin/tps/{tpsID}/activity` | `cmd/api/main.go:411` | electionId falsy |
| `pemira/src/services/adminUsers.ts:80` | GET | `/admin/users` | live | `/admin/users` | `cmd/api/main.go:371` | ?<filters> |
| `pemira/src/services/adminUsers.ts:92` | POST | `/admin/users` | live | `/admin/users` | `cmd/api/main.go:372` | - |
| `pemira/src/services/adminUsers.ts:105` | GET | `/admin/users/{userID}` | dead | `/admin/users/{userID}` | `cmd/api/main.go:373` | - |
| `pemira/src/services/adminUsers.ts:118` | PATCH | `/admin/users/{userID}` | live | `/admin/users/{userID}` | `cmd/api/main.go:374` | - |
| `pemira/src/services/adminUsers.ts:135` | POST | `/admin/users/{userID}/reset-password` | live | `/admin/users/{userID}/reset-password` | `cmd/api/main.go:375` | - |
| `pemira/src/services/adminUsers.ts:147` | POST | `/admin/users/{userID}/activate` | live | `/admin/users/{userID}/activate` | `cmd/api/main.go:376` | - |
| `pemira/src/services/adminUsers.ts:159` | POST | `/admin/users/{userID}/deactivate` | live | `/admin/users/{userID}/deactivate` | `cmd/api/main.go:377` | - |
| `pemira/src/services/adminUsers.ts:171` | DELETE | `/admin/users/{userID}` | live | `/admin/users/{userID}` | `cmd/api/main.go:378` | - |
| `pemira/src/services/auth.ts:103` | POST | `/auth/login` | live | `/auth/login` | `cmd/api/main.go:206` | voter login |
| `pemira/src/services/auth.ts:106` | POST | `/auth/reset-password` | live | `/auth/reset-password` | `cmd/api/main.go:209` | defect 1 (unauthenticated reset) |
| `pemira/src/services/auth.ts:122` | POST | `/auth/register/student` | live | `/auth/register/student` | `cmd/api/main.go:204` | - |
| `pemira/src/services/auth.ts:147` | POST | `/auth/register/lecturer-staff` | live | `/auth/register/lecturer-staff` | `cmd/api/main.go:205` | registerLecturerOrStaffV2 (RegisterNew) |
| `pemira/src/services/auth.ts:163` | GET | `/voters/register/check/{type}/{identifier}` | dead | **BROKEN: no route** (chi 404) | - | no Go route |
| `pemira/src/services/auth.ts:181` | POST | `/auth/register/lecturer-staff` | dead | `/auth/register/lecturer-staff` | `cmd/api/main.go:205` | legacy, only unrouted pages/Register.tsx |
| `pemira/src/services/auth.ts:199` | POST | `/auth/refresh` | dead | `/auth/refresh` | `cmd/api/main.go:207` | refreshToken() is never called |
| `pemira/src/services/auth.ts:203` | GET | `/auth/me` | live | `/auth/me` | `cmd/api/main.go:228` | voter dashboard |
| `pemira/src/services/candidateQr.ts:49` | GET | `/elections/{electionID}/qr-codes` | live | `/elections/{electionID}/qr-codes` | `cmd/api/main.go:218` | - |
| `pemira/src/services/meta.ts:60` | GET | `/meta/faculties-programs` | live | `/meta/faculties-programs` | `cmd/api/main.go:195` | - |
| `pemira/src/services/meta.ts:65` | GET | `/master/faculties` | live | `/master/faculties` | `cmd/api/main.go:196` | - |
| `pemira/src/services/meta.ts:70` | GET | `/master/study-programs` | live | `/master/study-programs` | `cmd/api/main.go:197` | ?faculty_id= |
| `pemira/src/services/meta.ts:74` | GET | `/master/lecturer-units` | live | `/master/lecturer-units` | `cmd/api/main.go:198` | - |
| `pemira/src/services/meta.ts:79` | GET | `/master/lecturer-positions` | live | `/master/lecturer-positions` | `cmd/api/main.go:199` | ?category= |
| `pemira/src/services/meta.ts:83` | GET | `/master/staff-units` | live | `/master/staff-units` | `cmd/api/main.go:200` | - |
| `pemira/src/services/meta.ts:87` | GET | `/master/staff-positions` | live | `/master/staff-positions` | `cmd/api/main.go:201` | - |
| `pemira/src/services/publicCandidates.ts:63` | GET | `/elections/{electionID}/candidates` | live | `/elections/{electionID}/candidates` | `cmd/api/main.go:221` | polled by public pages |
| `pemira/src/services/publicCandidates.ts:69` | GET | `/admin/elections/{electionID}/candidates` | fallback | `/admin/elections/{electionID}/candidates` | `cmd/api/main.go:320` | only with token, on any error of :63 |
| `pemira/src/services/publicCandidates.ts:87` | GET | `/elections/{electionID}/candidates/{candidateID}` | live | `/elections/{electionID}/candidates/{candidateID}` | `cmd/api/main.go:219` | - |
| `pemira/src/services/publicCandidates.ts:93` | GET | `/admin/elections/{electionID}/candidates/{candidateID}` | fallback | `/admin/elections/{electionID}/candidates/{candidateID}` | `cmd/api/main.go:322` | only with token, on any error of :87 |
| `pemira/src/services/publicElection.ts:83` | GET | `/elections` | fallback | `/elections` | `cmd/api/main.go:215` | fetchElectionListFallback, after :94/:99/:106 all 404 |
| `pemira/src/services/publicElection.ts:94` | GET | `/elections/current` | live | `/elections/current` | `cmd/api/main.go:213` | polled |
| `pemira/src/services/publicElection.ts:99` | GET | `/elections/current` | fallback | `/elections/current` | `cmd/api/main.go:213` | identical retry on 404 |
| `pemira/src/services/publicElection.ts:106` | GET | `/admin/elections/{electionID}/settings` | fallback | `/admin/elections/{electionID}/settings` | `cmd/api/main.go:285` | called WITHOUT token from public code: always 401 in Go |
| `pemira/src/services/publicElection.ts:149` | GET | `/elections/{electionID}/phases` | live | `/elections/{electionID}/phases` | `cmd/api/main.go:216` | - |
| `pemira/src/services/publicElection.ts:149` | GET | `/elections/{electionID}/timeline` | fallback | `/elections/{electionID}/timeline` | `cmd/api/main.go:217` | on error of /phases (same Go handler) |
| `pemira/src/services/tpsPanel.ts:66` | GET | `/admin/elections/{electionID}/tps/{tpsID}/dashboard` | live | `/admin/elections/{electionID}/tps/{tpsID}/dashboard` | `cmd/api/main.go:419` | - |
| `pemira/src/services/tpsPanel.ts:84` | GET | `/admin/elections/{electionID}/tps/{tpsID}/checkins` | live | `/admin/elections/{electionID}/tps/{tpsID}/checkins` | `cmd/api/main.go:422` | ?status= |
| `pemira/src/services/tpsPanel.ts:102` | GET | `/admin/elections/{electionID}/tps/{tpsID}/stats/timeline` | live | `/admin/elections/{electionID}/tps/{tpsID}/stats/timeline` | `cmd/api/main.go:426` | - |
| `pemira/src/services/tpsPanel.ts:111` | GET | `/admin/elections/{electionID}/tps/{tpsID}/logs` | dead | `/admin/elections/{electionID}/tps/{tpsID}/logs` | `cmd/api/main.go:427` | ?limit= |
| `pemira/src/services/tpsPanel.ts:128` | POST | `/admin/elections/{electionID}/tps/{tpsID}/checkin/scan` | live | `/admin/elections/{electionID}/tps/{tpsID}/checkin/scan` | `cmd/api/main.go:424` | when payload.qr_payload set |
| `pemira/src/services/tpsPanel.ts:128` | POST | `/admin/elections/{electionID}/tps/{tpsID}/checkin/manual` | live | `/admin/elections/{electionID}/tps/{tpsID}/checkin/manual` | `cmd/api/main.go:425` | otherwise |
| `pemira/src/services/tpsPanel.ts:154` | POST | `/admin/elections/{electionID}/tps/{tpsID}/checkins/{checkinID}/approve` | live | **BROKEN: no route** (chi 404) | - | no Go route |
| `pemira/src/services/tpsPanel.ts:158` | POST | `/admin/elections/{electionID}/tps/{tpsID}/checkins/{checkinID}/reject` | live | **BROKEN: no route** (chi 404) | - | no Go route |
| `pemira/src/services/tpsPanel.ts:166` | GET | `/admin/elections/{electionID}/tps/{tpsID}/status` | dead | `/admin/elections/{electionID}/tps/{tpsID}/status` | `cmd/api/main.go:421` | - |
| `pemira/src/services/tpsPanel.ts:177` | GET | `/admin/elections/{electionID}/tps/{tpsID}/checkins/{checkinID}` | dead | `/admin/elections/{electionID}/tps/{tpsID}/checkins/{checkinId}` | `cmd/api/main.go:423` | - |
| `pemira/src/services/voterHistory.ts:40` | GET | `/elections/{electionID}/me/history` | live | `/elections/{electionID}/me/history` | `cmd/api/main.go:236` | - |
| `pemira/src/services/voterProfile.ts:93` | GET | `/voters/me/complete-profile` | live | `/voters/me/complete-profile` | `internal/voter/profile_handler.go:25` | ?election_id= |
| `pemira/src/services/voterProfile.ts:112` | PUT | `/voters/me/profile` | live | `/voters/me/profile` | `internal/voter/profile_handler.go:26` | - |
| `pemira/src/services/voterProfile.ts:132` | POST | `/voters/me/change-password` | live | `/voters/me/change-password` | `internal/voter/profile_handler.go:28` | - |
| `pemira/src/services/voterProfile.ts:145` | PUT | `/voters/me/voting-method` | dead | `/voters/me/voting-method` | `internal/voter/profile_handler.go:27` | - |
| `pemira/src/services/voterProfile.ts:164` | GET | `/voters/me/participation-stats` | live | `/voters/me/participation-stats` | `internal/voter/profile_handler.go:29` | ?election_id= |
| `pemira/src/services/voterProfile.ts:182` | DELETE | `/voters/me/photo` | dead | `/voters/me/photo` | `internal/voter/profile_handler.go:30` | - |
| `pemira/src/services/voterQr.ts:19` | GET | `/voters/{voterID}/tps/qr` | live | `/voters/{voterID}/tps/qr` | `cmd/api/main.go:243` | ?election_id= |
| `pemira/src/services/voterQr.ts:29` | POST | `/voters/{voterID}/tps/qr` | dead | `/voters/{voterID}/tps/qr` | `cmd/api/main.go:244` | only unrouted pages/Register.tsx |
| `pemira/src/services/voterRegistration.ts:27` | POST | `/voters/me/elections/{electionID}/register` | dead | `/voters/me/elections/{electionID}/register` | `cmd/api/main.go:239` | - |
| `pemira/src/services/voterRegistration.ts:47` | GET | `/voters/me/elections/{electionID}/status` | dead | `/voters/me/elections/{electionID}/status` | `cmd/api/main.go:240` | - |
| `pemira/src/services/voterStatus.ts:35` | GET | `/voters/me/elections/{electionID}/status` | live | `/voters/me/elections/{electionID}/status` | `cmd/api/main.go:240` | ?_t= |
| `pemira/src/services/voterStatus.ts:56` | GET | `/elections/{electionID}/me/status` | fallback | `/elections/{electionID}/me/status` | `cmd/api/main.go:235` | on 404 of :35 |
| `pemira/src/services/voterStatus.ts:63` | GET | `/voters/me/elections/{electionID}/status` | dead | `/voters/me/elections/{electionID}/status` | `cmd/api/main.go:240` | - |

### Frontend calls with no Go route (broken calls)

| Call site | Method | Path | Reach | Note | chi matched |
|---|---|---|---|---|---|
| `pemira/src/services/adminDpt.ts:381` | GET | `/admin/voters/{voterID}` | fallback | after :372 finds nothing | `/api/v1/admin/voters/*` (404) |
| `pemira/src/services/auth.ts:163` | GET | `/voters/register/check/{type}/{identifier}` | dead | no Go route | `/api/v1/*` (404) |
| `pemira/src/services/tpsPanel.ts:154` | POST | `/admin/elections/{electionID}/tps/{tpsID}/checkins/{checkinID}/approve` | live | no Go route | `/api/v1/admin/elections/{electionID}/tps/{tpsID}/*` (404) |
| `pemira/src/services/tpsPanel.ts:158` | POST | `/admin/elections/{electionID}/tps/{tpsID}/checkins/{checkinID}/reject` | live | no Go route | `/api/v1/admin/elections/{electionID}/tps/{tpsID}/*` (404) |

### Summary

- registrations: 162 (distinct METHOD+path: 157)
- under /api/v1: 159
- from package RegisterRoutes/Mount: 19; direct in main.go: 143
- unreachable in Go: 12
- labels: alias 9, unused 56, used 97
- secrecy-flagged registrations: 32 (used: 14); >4MB: 4
- frontend request variants: 138 (cond 5, dead 23, fallback 10, live 100); broken: 4
- distinct Go routes reached by live/fallback frontend requests: 97
