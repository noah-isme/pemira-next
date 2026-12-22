# TPS flow specification (plan step 19)

Status: specification, written before any vote-engine or station code. Source of truth for steps 22, 27 and 31 to 33. Where this file and the plan's "TPS voting: the flow that will be built" disagree, the plan wins and this file is wrong; where this file is silent, the plan applies.

Reference points read while writing: `.plans/nextjs-rewrite.md` (TPS Context table, secrecy section, lock table, flow), `pemira-next/src/views/TPS*.tsx`, `VotingTPS.tsx`, `VoterQRScanner.tsx`, `AdminTPS*.tsx`, `src/services/tpsPanel.ts`, `adminTps.ts`, `voterQr.ts`, `src/hooks/useTPSPanelStore.tsx`, and Go `pemira-api/internal/tps`, `internal/voting` (read only, as oracle).

## 0. Conventions used throughout

- Base path `/api/v1`. Success envelope `{ "data": ... }`; error envelope `{ "code", "message", "details" }` (same as Go). Times are RFC 3339 with offset; the server reports `server_now` in every polled response.
- Roles: `VOTER`; `TPS_OPERATOR` (scoped to the stations assigned to the account); `ADMIN` and `SUPER_ADMIN` (any station). "Panel roles" = TPS_OPERATOR, ADMIN, SUPER_ADMIN. Station scope: a TPS_OPERATOR assigned to station A gets 403 `TPS_ACCESS_DENIED` on every request naming station B.
- Authenticated responses are `Cache-Control: private, no-store`. Auth is the cookie session of step 15; handlers call `requireAuth(request, roles)`.
- Time comes from the injectable `now()`; every lifetime in this file is tested by moving that clock, never by sleeping.
- "Open" check-in = status PENDING or APPROVED and not past its `expires_at` (effective state, section 2.2).
- "Lock row" names a row of the plan's lock table. This file adds no row and changes no order. One footnote the plan does not state: the `voter_tps_qr` row is read or updated only while holding that voter's `voter_status` lock, or alone in a single statement that holds nothing else, so it adds no ordering constraint.
- Test names are stable identifiers `tps.rule.<slug>` (section 11). The prefix after `tps.rule.` says the side where it is not the server: `phone.` or `panel.`.

## 1. TPS Context table: every row resolved

| # | State today | Resolution | By |
|---|---|---|---|
| 1 | Voter scans the TPS QR; scanner never advances, no API call | Real | `POST /api/v1/tps/checkin/scan` (T1); continuous decode, section 6 and 9 |
| 2 | Eligibility screen hardcoded "valid" | Real | `GET /api/v1/voting/tps/status` |
| 3 | Voter casts at TPS: mock candidates, `setTimeout`, `sessionStorage` | Real | candidates from the public `GET /api/v1/elections/{electionID}/candidates` (step 20), vote by `POST /api/v1/voting/tps/cast` (T9) |
| 4 | Operator dashboard and check-in list | Real (kept, contract tightened) | `GET /api/v1/admin/elections/{electionID}/tps/{tpsID}/dashboard` and `.../checkins` |
| 5 | "Scan voter QR" button drops `tpsId` | Real | `tpsId` is carried in every panel URL (section 6.2); scan by `POST .../checkin/scan` (T2) |
| 6 | Operator scan and manual check-in | Real (payload format changes) | `POST .../checkin/scan` (T2), `POST .../checkin/manual` (T3) |
| 7 | Approve and reject: frontend calls routes Go never registered | Real | `POST .../checkins/{checkinID}/approve` (T4), `.../reject` (T5); `.../cancel` (T8) is added |
| 8 | Panel "voting room" simulation | Removed | route `/tps-panel/mode-voting` becomes a redirect to `/tps-panel` keeping the query string; view, `src/data/tpsPanel.ts` candidate data and the store's voting-room state are deleted (step 33, dead files step 34) |
| 9 | `GET /voting/tps/status` and `GET /voting/receipt` stubs | `/voting/tps/status`: real. `/voting/receipt`: real, owned by step 22 (time, method and whether it is signed, both channels); the TPS screens read the same facts from the status response and ask it only when a check-in is over while a vote that was sent has no answer (section 9.1) | `GET /api/v1/voting/tps/status`; `GET /api/v1/voting/receipt` |
| 10 | Check-in expiry: 15 min set at approval, enforced only at cast; PENDING never expires | Real | PENDING 10 min and APPROVED 15 min, enforced on every read and every transition, persisted at creation and at close (section 2.3) |
| 11 | QR formats: station `PEMIRA\|code\|secret`; dashboard shows `vqr_...` that the operator scan rejects | Real, one format per kind | voter `PEMIRA\|V1\|...` by `GET /api/v1/voters/me/tps/qr`; station `PEMIRA\|S1\|...` by the admin print endpoint (sections 3 and 4) |

### 1.1 Removed outright (not ported; every route is listed in `docs/parity/not-ported.md`)

| What | Where it lives today |
|---|---|
| Printed ballot QR and candidate QR generation | `POST /voting/tps/ballots/parse-qr`, `POST /voting/tps/ballots/cast-from-qr`, `GET /elections/{id}/qr-codes`, `voting/ballot_qr.go`, `tps_ballot_scans` |
| Scan-candidate screen and operator scanning a ballot for a voter | `/voting-tps/scan-candidate` (`VoterQRScanner.tsx`), `POST /tps/{tpsID}/checkins/{checkinID}/scan-candidate` |
| Simple operator check-in (second, unused way) | `POST /tps/{tpsID}/checkins` (`CreateCheckinSimple`) |
| Operator-panel voting room | `/tps-panel/mode-voting`, `TPSPanelVotingRoom.tsx` |
| Separate panel sign-in | `POST /tps-panel/auth/login` (no caller; operators sign in through `/admin/login` and the step 15 session) |
| Unused duplicates | `GET .../tps/{tpsID}/stats` (the dashboard carries the counters), `GET .../tps/{tpsID}/status` and `GET .../logs` (folded into dashboard and the check-in list), `GET /tps/checkin/status` (replaced by `GET /voting/tps/status`), `GET /admin/elections/{id}/tps/monitor` and the shadowed election-scoped admin copies |
| Mock operator actions | "Tutup TPS" button on the settings screen (`setPanelStatus('Ditutup')`), "Download daftar hadir" `alert` |

### 1.2 Frontend calls that target a missing route today: every one defined or deleted

| Call site | Target today | Decision |
|---|---|---|
| `src/services/tpsPanel.ts:154` `approveTpsCheckin` (used by `useTPSPanelStore.tsx:272`) | `POST /admin/elections/{id}/tps/{tpsID}/checkins/{checkinID}/approve`, not registered in Go | Defined: T4 (section 5.3) |
| `src/services/tpsPanel.ts:158` `rejectTpsCheckin` (used by `useTPSPanelStore.tsx:280`) | `.../reject`, not registered | Defined: T5 |
| `src/services/voterQr.ts:17` `getVoterQr(token, voterId)` | `GET /voters/{voterID}/tps/qr`, registered but guessable by id and returning a `vqr_` token no scanner accepts | Re-pointed to `GET /api/v1/voters/me/tps/qr` (section 5.1); the `voterId` argument is deleted |
| `src/services/voterQr.ts:29` `rotateVoterQr` (dead) | `POST /voters/{voterID}/tps/qr` | Re-pointed to `POST /api/v1/voters/me/tps/qr/rotate`; kept only because the dashboard offers "Buat ulang QR" (step 32) |
| `src/services/tpsPanel.ts:165` `fetchTpsPanelStatus`, `:110` `fetchTpsPanelLogs`, `:176` `fetchCheckinDetail` | `.../status`, `.../logs` registered, no caller; detail registered | `fetchTpsPanelStatus` and `fetchTpsPanelLogs` deleted with their routes; `fetchCheckinDetail` kept (P5 detail screen) |
| `createTpsCheckin` body `{ qr_token, registration_qr_payload }` and `{ nim, registration_code }` | accepted by Go through aliases | One field each: `{ qr_payload }` and `{ nim }` (section 5.2) |
| (new) operator has no way to learn its `tpsId` | the URL had to be typed or come from an admin page | `GET /api/v1/tps-panel/assignments` (section 5.2); step 33 calls it when `tpsId` is absent |

No other frontend call under `src/services` or `src/hooks` targets a TPS route absent from this file (grep of `/tps`, `/voting/`, `checkin`, `tps/qr` done when writing; re-run when step 33 closes).

## 2. Check-in state machine

### 2.1 States and storage

States: `PENDING`, `APPROVED`, `REJECTED`, `EXPIRED`, `CANCELLED`, `USED`. `REJECTED`, `EXPIRED`, `CANCELLED`, `USED` are terminal. A row in `tps_checkins` carries: election, station (composite with election, C16), voter, `status`, `source` (`VOTER_SCAN`, `OPERATOR_SCAN`, `OPERATOR_MANUAL`), `scan_at`, `created_at`, `expires_at` (NOT NULL), `approved_at`, `approved_by_id`, `rejected_by_id` (both reference `user_accounts`, ON DELETE SET NULL), `rejection_reason` (1 to 140 characters), `cancelled_by` (`VOTER`, `OPERATOR`, `ONLINE_CAST`, `ADMIN`; set if and only if CANCELLED), `used_at` (set if and only if USED), `ended_at` (NULL if and only if PENDING or APPROVED), and `qr_id` (the station QR used; NULL for operator-created rows). `qr_id` is a composite reference `(tps_id, qr_id)` to `tps_qr (tps_id, id)` (`tps_checkins_qr_fkey`), so a check-in can only name a QR of its own station. No candidate and no vote reference is ever stored here. C15 gives the unique partial index "one PENDING or APPROVED row per voter per election" (`ux_tps_checkins_one_open`); all of these columns, checks and keys exist in `db/migrations/0001_init.sql`.

```
          T1 voter scan                T4 approve
  (none) ------------------> PENDING ------------------> APPROVED --T9 cast--> USED
     |  T2 operator scan        |  \                        |  \
     |  T3 operator manual      |   \ T5 reject             |   \ T7/T8 cancel
     +------------------------------> REJECTED             |    +--> CANCELLED
                                 |                          |
                                 +--T6 cancel--> CANCELLED  +--- T10 online cast / T11 blacklist --> CANCELLED
              T12 stale at next creation, T13 at close ------> EXPIRED  (from PENDING or APPROVED)
```

### 2.2 Effective state (what every read shows)

`effective(row, election, now)` is `EXPIRED` when the stored status is PENDING or APPROVED and either `row.expires_at <= now` or `votingHasEnded(election, now)`; otherwise it is the stored status. Every endpoint that returns a check-in returns the effective state, computed in SQL (`CASE WHEN status IN ('PENDING','APPROVED') AND (expires_at <= now() ...)`), so a read never writes and never waits behind a cast. The stored value is corrected only by T12 and T13.

### 2.3 Lifetimes

- PENDING: `expires_at = created_at + 10 minutes`.
- APPROVED: `expires_at = least(approved_at + 15 minutes, voting end time when set)`. An operator-created check-in (T2, T3) is APPROVED at creation, so its `approved_at` is its creation time. If an admin extends the end time later, existing rows keep their stored `expires_at`; those voters check in again.
- An admin closing voting expires everything still open at once (T13) and records `elections.admin_closed_at`. Scheduled end is covered by the `expires_at` cap and by `votingHasEnded` in 2.2 and in the cast transaction.
- Nothing extends a lifetime. Approving a PENDING row replaces its 10-minute deadline with the 15-minute one.

### 2.4 Transition table

Owner = the actor that causes the transition. Each row has one owner, one endpoint and one lock-table row. Operator-owned transitions require the station scope of section 0.

| T | From to | Owner | Endpoint | Lock-table row | Preconditions and effect |
|---|---|---|---|---|---|
| T1 | none to PENDING | Voter | `POST /api/v1/tps/checkin/scan` | Create a check-in | Station QR valid and active (section 4); election `tps_enabled` and voting open; station ACTIVE; `voter_status.is_eligible` true (the single eligibility and blacklist check; `NOT_ON_ROLL` is a missing `voter_status` row) and `has_voted` false. Locks election `FOR KEY SHARE`, then `voter_status FOR UPDATE`, then expires the voter's stale rows (T12), then inserts. `source = VOTER_SCAN`, `qr_id` = the id of the active `tps_qr` row of this station that matched. If the voter already has an open check-in at this station the call returns it (200) and writes nothing. At another station: 409 `CHECKIN_EXISTS` |
| T2 | none to APPROVED | Operator | `POST /api/v1/admin/elections/{electionID}/tps/{tpsID}/checkin/scan` | Create a check-in | Voter QR valid (section 3). Same checks and lock order as T1; inserts APPROVED with `approved_by_id`, `approved_at`, `source = OPERATOR_SCAN`, `qr_id` NULL. Existing open check-in at this station: if APPROVED, returned (200, `created:false`); if PENDING, it is approved in place under the Approve row's order (this is the one case where the scan acts as T4 and is recorded as T4 in the audit row) |
| T3 | none to APPROVED | Operator | `POST /api/v1/admin/elections/{electionID}/tps/{tpsID}/checkin/manual` | Create a check-in | Body `{ nim }`; the operator has checked the physical ID. Same as T2 with `source = OPERATOR_MANUAL` (`qr_id` NULL). NIM not on this election's roll: 404 `VOTER_NOT_FOUND` |
| T4 | PENDING to APPROVED | Operator | `POST .../checkins/{checkinID}/approve` | Approve, reject, cancel a check-in | Plain unlocked read of the row for `voter_id` and station, then election `FOR KEY SHARE`, `voter_status FOR UPDATE`, check-in `FOR UPDATE`, then re-read status. PENDING and not past `expires_at`, voter not voted, voting open. Sets `approved_at`, `approved_by_id`, new `expires_at` (2.3) |
| T5 | PENDING to REJECTED | Operator | `POST .../checkins/{checkinID}/reject` | Approve, reject, cancel a check-in | Same lock order as T4. Body `{ reason }`. Sets `rejected_by_id`, `rejection_reason`, `ended_at`. The voter may check in again at once |
| T6 | PENDING to CANCELLED | Voter | `POST /api/v1/tps/checkin/cancel` | Approve, reject, cancel a check-in | Body `{ checkin_id }` of the voter's own row. `cancelled_by = VOTER` |
| T7 | APPROVED to CANCELLED | Voter | `POST /api/v1/tps/checkin/cancel` | Approve, reject, cancel a check-in | As T6 |
| T8 | APPROVED to CANCELLED | Operator | `POST .../checkins/{checkinID}/cancel` | Approve, reject, cancel a check-in | Withdraws an approval given to the wrong person. `cancelled_by = OPERATOR`. Not offered for PENDING (that is reject) |
| T9 | APPROVED to USED | Cast engine | `POST /api/v1/voting/tps/cast` | Cast | Inside the vote transaction: election `FOR KEY SHARE`, `voter_status FOR UPDATE`, the voter's open check-in `FOR UPDATE`; the row must be APPROVED, at the station the cast names (by the row, not by the body), not past `expires_at`, `votingHasEnded` false. `INSERT votes` and `UPDATE voter_status` (including the idempotency-key hash) and `UPDATE tps_checkins SET status='USED', used_at, ended_at` commit together. Station comes from the check-in row |
| T10 | PENDING or APPROVED to CANCELLED | Voter, by casting online | `POST /api/v1/voting/online/cast` (step 22) | Cast | Same transaction as the online vote; `cancelled_by = ONLINE_CAST`. A row already past its lifetime is stored EXPIRED instead, which is what every read already showed |
| T11 | PENDING or APPROVED to CANCELLED | Admin | the blacklist and eligibility endpoints of step 26 (`POST .../voters/{voterID}/blacklist` and the eligibility change) | Blacklist, unblacklist, change eligibility | Blacklist = `voter_status.is_eligible` set to false (the single column every eligibility check reads) plus `user_accounts.is_active` set to false for the voter's account (sign-in); both in the same transaction as cancelling the voter's open rows (`status = CANCELLED`, `cancelled_by = ADMIN`, `ended_at`) under the same locks. Unblacklisting sets `is_eligible` true and `is_active` true and revives no check-in. (Deleting a voter is refused once voting opened, so no open row can exist then; the row of the lock table is kept for order only) |
| T12 | PENDING or APPROVED to EXPIRED, stale rows | Clock, persisted by the voter's next creation | the creating endpoint, that is T1, T2 or T3 (one shared function `expireStaleCheckins(tx, electionId, voterId, now)`) | Create a check-in | Run under the `voter_status` lock, before the insert, so a stale row can never block the unique index. Rows past `expires_at` or after voting ended only |
| T13 | PENDING or APPROVED to EXPIRED, all open rows | Admin, by closing voting | `POST /api/v1/admin/elections/{electionID}/actions/close-voting` (step 23, step 24 phases) | Close voting | Under `FOR UPDATE` on the election row taken first, one bulk `UPDATE ... SET status='EXPIRED', ended_at=now` of every open row of the election, before sealing, and sets `elections.admin_closed_at = now` in the same transaction (the record that voting was closed by an admin and not by the schedule; the lazy status update never writes it). No `voter_status` lock is needed: the exclusive election lock excludes every other writer |

Reading T12 and T13 against the "exactly one endpoint" rule. Expiry is a function of the clock, so it has no endpoint of its own. Its stored value is written at two persistence points only: creation (T12, one shared function called by the three creating endpoints, tested for each) and close (T13). Everything else computes the effective state (2.2) and refuses, without writing. This is the one place the acceptance wording is applied to a shared function, and it is called out for the momus review of step 31.

Refusals that are not transitions: approve, reject, voter cancel and operator cancel of a row whose effective state is EXPIRED answer 409 `CHECKIN_EXPIRED` and write nothing; cast of such a row answers 409 `CHECKIN_EXPIRED`.

### 2.5 Invariants (each is asserted by a named test in section 11)

1. At most one PENDING or APPROVED row per voter per election, at all times, including under concurrency.
2. A row becomes USED only inside the transaction that inserts the vote and sets `has_voted`; a USED row exists if and only if a TPS vote of that voter exists (counted, never joined).
3. A voter with `has_voted` has no open row.
4. A terminal row never changes again.
5. The second of two operators acting on one row never changes it and always gets 409 with the current state.
6. No `tps_checkins` column, response, log or audit row identifies a candidate.

## 3. The voter QR (one format, short-lived, rotating)

The dashboard QR and the operator scanner use exactly one format, produced by one function and parsed by one function in `src/server/voting/voter-qr.ts` (a `server-only` module; the browser only renders the string).

```
PEMIRA|V1|<election_id>|<voter_id>|<exp_unix>|<mac>
mac = base32(HMAC-SHA256(voter_tps_qr.secret, "V1|<election_id>|<voter_id>|<exp_unix>")) first 26 characters (130 bits)
```

- `voter_tps_qr` (`election_id`, `voter_id`, `secret`, `rotated_at`, `created_at`; one row per election and voter) is created lazily with `INSERT ... ON CONFLICT DO NOTHING` on the first issue. `secret` is a `text` column (no `bytea`): 32 random bytes encoded as base64url without padding, 43 characters, and the encoded string is the HMAC key; `chk_voter_tps_qr_secret_length` requires at least 43 characters. The payload carries no password, no NIM, no name.
- Lifetime: `exp_unix = issue time + 120 s`. The server accepts a payload while `exp_unix > now`, no earlier than its issue and no later than 120 s after.
- Rotation, two layers. (a) Routine: the dashboard asks for a new payload every 90 s while the QR is on screen and the tab is visible, so a QR on screen is always fresh and an old screenshot dies within 120 s. The response carries `refresh_after` (90 s) so the client does not hardcode it. (b) Explicit: `POST /api/v1/voters/me/tps/qr/rotate` replaces the voter's `secret`, invalidating every outstanding payload at once (used if a photo of the QR leaked).
- Not single-use. A successful scan does not rotate the secret, because an operator's camera re-decodes the same code and the second decode should show the existing check-in, not "invalid". What a replayed photo can do within its 120 s is create an APPROVED check-in for the voter at a station; it cannot cast, because casting needs that voter's own session. The voter can cancel it (T7) and the operator who scanned it saw the voter's name and was verifying identity anyway.
- Refusals: wrong kind (a station QR in the voter scanner or the reverse): 400 `QR_WRONG_KIND`; unparsable or bad `mac`: 400 `QR_INVALID`; past `exp_unix`: 400 `QR_EXPIRED`; voter id not enrolled in the election named in the payload or the payload's election is not the station's: 400 `QR_INVALID`. The legacy `vqr_` token and `E:..|V:..|T:..` form are not accepted anywhere.
- Issue is refused (409) before voting opens (`VOTING_NOT_OPEN`), after it ended (`VOTING_CLOSED`) and for a voter who has voted (`ALREADY_VOTED`), so the dashboard QR panel shows an explanation, not a stale code.
- Cost: one invocation per 90 s per voter with the QR on screen; the response is about 250 bytes.
- Secrecy: `voter_tps_qr` is a voter-side table (listed in the plan's secrecy test) and holds nothing about a vote.

## 4. The station QR, its secret, and rotation

```
PEMIRA|S1|<tps_code>|<secret>        secret = 16 random bytes, base32, 26 characters (128 bits)
```

`tps_qr.secret` is a `text` column (no `bytea`) with `chk_tps_qr_secret_length` (at least 26 characters) and a unique index `ux_tps_qr_secret`; one active row per station (`ux_tps_active_qr`). A check-in made from this QR stores its row id in `tps_checkins.qr_id`, which the composite key of section 2.1 restricts to the same station.

- Printed once per station by `GET /api/v1/admin/tps/{tpsID}/qr/print` (ADMIN, SUPER_ADMIN) and posted at the station. The secret is stored in plaintext in `tps_qr` because the committee must be able to reprint it; compared in constant time. It is a deployment-wide fact, not per voter.
- Only the print endpoint returns the whole payload. `GET /admin/tps/{tpsID}/qr` (metadata) returns `id`, `created_at`, `is_active` and a `token_hint` (last four characters); the lists and detail pages never contain the secret. This removes `qr_token` from the metadata response, a deviation step 27 registers.
- What exposure of the secret allows. Anyone holding it (a photo of the poster, a leaked print) who is a signed-in eligible voter can create a PENDING check-in at that station from anywhere. They cannot vote: a PENDING row does nothing until a station operator, who is looking at the person, approves it, and a voter casts only on their own session. What it does allow is filling that station's queue with requests and making the operator's job harder (nuisance, not a vote). One open check-in per voter and the throttle bound this to the number of eligible accounts times one.
- Limiting it. (a) Rotation: `POST /api/v1/admin/tps/{tpsID}/qr/rotate` (ADMIN, SUPER_ADMIN) makes the old QR inactive in the same transaction that creates the new one; the old poster answers 400 `QR_REVOKED` from that moment. Rows already PENDING stay valid, because an operator will still verify each person. The operator reprints from the print endpoint. (b) The throttle bucket `tps_checkin` (section 5.1) applies to the scan before the secret comparison, so guessing is limited and a 128-bit secret is not guessable anyway. (c) Rotation and print each write an `admin_audit_log` row (actor, station, time; never the secret).
- Station checks at T1: station exists and belongs to the election named by the QR's election; `status = ACTIVE` (409 `TPS_INACTIVE` otherwise); election `tps_enabled`. The station's `open_time` and `close_time` are shown for information and are not enforced (an extended election must not be blocked by a station clock).

## 5. API contract of every TPS endpoint

All paths are under `/api/v1`. Error codes are listed once in 5.6. "Lock" names the row of the lock table.

### 5.1 Voter endpoints (role VOTER, own account only)

| Method and path | Request | Success | Errors | Lock |
|---|---|---|---|---|
| `GET /voters/me/tps/qr` | none | 200 `{ election_id, payload, issued_at, expires_at, refresh_after_seconds: 90, server_now }` | 401, 403 `FORBIDDEN` (not a voter), 403 `NOT_ELIGIBLE`, 409 `VOTING_NOT_OPEN`, `VOTING_CLOSED`, `ALREADY_VOTED` | none: one upsert statement, nothing else held |
| `POST /voters/me/tps/qr/rotate` | none | 200 `{ rotated_at }` | 401, 403, 409 as above | none (single `UPDATE`) |
| `POST /tps/checkin/scan` | `{ "qr_payload": "PEMIRA\|S1\|..." }` | 201 `{ created: true, checkin }` or 200 `{ created: false, checkin }` (voter already open at this station) | 400 `QR_INVALID`, `QR_WRONG_KIND`, `QR_REVOKED`; 403 `NOT_ELIGIBLE` (details.reason `BLACKLISTED` or `NOT_ON_ROLL`); 404 `TPS_NOT_FOUND`; 409 `ALREADY_VOTED`, `CHECKIN_EXISTS` (details: station, status), `TPS_INACTIVE`, `TPS_NOT_ENABLED`, `VOTING_NOT_OPEN` (also when the election is not the current one), `VOTING_CLOSED`; 429 `RATE_LIMITED` | Create a check-in (T1, T12) |
| `POST /tps/checkin/cancel` | `{ "checkin_id": 123 }` | 200 `{ checkin }` with `status: CANCELLED`; already CANCELLED returns 200 the same way (safe to retry after a lost response) | 404 `CHECKIN_NOT_FOUND` (also for another voter's id); 409 `CHECKIN_NOT_OPEN` (details.status is APPROVED-turned-USED, REJECTED or EXPIRED) , `CHECKIN_EXPIRED` | Approve, reject, cancel (T6, T7) |
| `GET /voting/tps/status` | none | 200 `{ server_now, election: { id, status, voting_start_at, voting_end_at, voting_open, tps_enabled }, voter: { eligible, has_voted, voted_at, voted_method, voted_tps: { id, name } }, checkin: null or { id, status (effective), source, tps: { id, code, name }, created_at, expires_at, approved_at, ended_at, rejection_reason } }`. `checkin` is the voter's most recent row of the election, any state; the screens decide how long to show a terminal one. `voted_*` are null until the vote | 401, 403 | none: read only |
| `POST /voting/tps/cast` | header `Idempotency-Key: <uuid v4>` (generated by the client, one per ballot attempt); body `{ "candidate_id": 12 }`. No `tps_id`: the station is the check-in's | 200 `{ voted: true, method: "TPS", voted_at, tps: { id, name } }`. A retry with the same key returns the same body, and exactly one vote exists. No candidate and no code in any response | 400 `VALIDATION_ERROR` (missing key); 403 `NOT_ELIGIBLE`; 409 `CHECKIN_REQUIRED` (none or still PENDING), `CHECKIN_EXPIRED`, `VOTING_CLOSED`, `ALREADY_VOTED` (different key; body carries the same confirmation `{ voted_at, method }` per plan), `CANDIDATE_INVALID` (422 if not in this election or not published); 429 `RATE_LIMITED` with `Retry-After` (outcome unknown, not "not recorded"); 503 `SERVICE_BUSY` with `Retry-After` | Cast (T9) |

`Idempotency-Key` is a header, the same one the online cast uses (step 22), so one client helper serves both; the rule tests in section 11 are written against "the key" and do not depend on the carrier.

The key is checked first, before the check-in: after a committed cast the check-in is USED, and a retry must still return the confirmation, not `CHECKIN_REQUIRED` (`tps.rule.cast-retry-same-key-confirmation`, `tps.rule.cast-idempotency-before-checkin-check`).

Account of the page: every request of the app names the account its page was opened by in `X-Expected-Account`, because the tabs of a browser share their cookies. `requireAuth` answers 409 `ACCOUNT_MISMATCH` when the session is another account's, and for any write that names none, before anything is counted, locked or written (register DEV-S8; test: `tests/integration/server/page-account.test.ts`). The header only confirms: the voter is always the session's.

Throttle of casts: bucket `cast.voter` on `POST /voting/tps/cast` and `POST /voting/online/cast` together, 30 per voter and minute, counted in a statement of its own before the cast's transaction (no lock that voters share, no counter per IP). A phone repeats a cast at most 5 times a minute by itself, about 10 with checks and resends by hand. A voter who has voted passes over the limit too and gets the confirmation (test: `tests/integration/server/cast-throttle.test.ts`).

Throttle: bucket `tps_checkin` on `POST /tps/checkin/scan` and on the two operator creation endpoints, incremented before any QR verification (plan's throttle order): per voter three separate counters of 10 per minute each (the voter's own scans, operator scans of the voter's QR, manual entries of the NIM), so an operator's attempts never use up the voter's; per IP 300 per minute (a station's Wi-Fi shares an address). 429 carries `Retry-After`. Constants live in config and are asserted by `tps.rule.checkin-throttled`.

### 5.2 Operator endpoints (panel roles, station-scoped)

Prefix `P = /admin/elections/{electionID}/tps/{tpsID}`. The station must belong to the election (404 otherwise).

| Method and path | Request | Success | Errors | Lock |
|---|---|---|---|---|
| `GET /tps-panel/assignments` | none | 200 `{ items: [{ election_id, tps: { id, code, name, status } }] }`; TPS_OPERATOR gets the stations assigned for the active election; ADMIN and SUPER_ADMIN get every ACTIVE station of it | 401, 403 | none |
| `GET P/dashboard` | none | 200 `{ election: { id, status, voting_start_at, voting_end_at }, tps: { id, code, name, location, status, open_time, close_time }, me: { user_id, name, role }, summary, last_activity_at, server_now }`. `summary = { pending, approved, used, rejected, expired, cancelled }` for this station. `last_activity_at` comes from `tps_checkins` times, never from `votes` | 401, 403 `TPS_ACCESS_DENIED`, 404 | none |
| `GET P/checkins?status=OPEN\|ALL\|<STATE>&limit=50&before=<id>` | `limit` max 200 | 200 `{ items: [CheckinItem], summary, server_now, next_before }`. `OPEN` is PENDING and APPROVED (oldest first). `ALL` is newest first by last change. This is the one poll the panel makes (section 8) | 400 `VALIDATION_ERROR`, 401, 403, 404 | none |
| `GET P/checkins/{checkinID}` | none | 200 `{ checkin: CheckinItem }` | 401, 403, 404 `CHECKIN_NOT_FOUND` (also for another station's id) | none |
| `POST P/checkin/scan` | `{ "qr_payload": "PEMIRA\|V1\|..." }` | 201 `{ created: true, checkin }` or 200 `{ created: false, checkin }` | 400 `QR_INVALID`, `QR_WRONG_KIND`, `QR_EXPIRED`; 403 `NOT_ELIGIBLE`; 409 `ALREADY_VOTED`, `CHECKIN_EXISTS` (open at another station), `TPS_INACTIVE`, `VOTING_NOT_OPEN` (also when the election is not the current one), `VOTING_CLOSED`; 429 | Create a check-in (T2, T12) |
| `POST P/checkin/manual` | `{ "nim": "2310..." }` | as above | as above plus 404 `VOTER_NOT_FOUND` | Create a check-in (T3, T12) |
| `POST P/checkins/{checkinID}/approve` | none | 200 `{ checkin }` with APPROVED | 403 `NOT_ELIGIBLE`; 404; 409 `CHECKIN_NOT_PENDING` (details: `current_status`, `acted_by_me`), `CHECKIN_EXPIRED`, `ALREADY_VOTED`, `VOTING_CLOSED`, `VOTING_NOT_OPEN` (also when the election is not the current one), `TPS_NOT_ENABLED`, `TPS_INACTIVE` | Approve, reject, cancel (T4) |
| `POST P/checkins/{checkinID}/reject` | `{ "reason": "..." }` (1 to 140 chars) | 200 `{ checkin }` with REJECTED | 422 `VALIDATION_ERROR`; 404; 409 `CHECKIN_NOT_PENDING`, `CHECKIN_EXPIRED`, `VOTING_CLOSED` as approve | Approve, reject, cancel (T5) |
| `POST P/checkins/{checkinID}/cancel` | none | 200 `{ checkin }` with CANCELLED; already CANCELLED by the same call returns 200 | 404; 409 `CHECKIN_NOT_OPEN` (details.current_status), `CHECKIN_EXPIRED` | Approve, reject, cancel (T8) |
| `GET P/stats/timeline` | none | 200 `{ points: [{ hour (UTC+7 hour start), checked_in, voted }] }`; `checked_in` buckets `approved_at`, `voted` buckets `used_at`. Fixes oracle defect BIW-1 (Go 500) | 401, 403, 404 | none |

`CheckinItem = { id, status (effective), source, voter: { id, nim, name, faculty, study_program, cohort_year }, created_at, expires_at, approved_at, ended_at, rejection_reason, approved_by_name }`. Voter fields are identity only. `ended_at` of a USED row is exactly the voter's `voted_at`. There is no candidate field, no receipt, no link to a vote row.

A repeat of the same approve (lost response, double tap) from the same operator gets 409 `CHECKIN_NOT_PENDING` with `details.current_status = APPROVED` and `details.acted_by_me = true`; the panel treats exactly that combination as success.

### 5.3 Admin endpoints (ADMIN, SUPER_ADMIN; owner step 27, shapes follow Go and the live `adminTps.ts`)

| Method and path | Notes |
|---|---|
| `GET /admin/tps?election_id=`, `POST /admin/tps`, `GET/PUT/DELETE /admin/tps/{tpsID}` | Kept as the frontend uses them. Duplicate code: 409 (oracle defect BIW-4). Delete refused once voting has opened (plan assumption) |
| `GET /admin/tps/{tpsID}/qr` | Metadata without the secret (section 4) |
| `POST /admin/tps/{tpsID}/qr/rotate` | Section 4. Returns metadata, not the payload |
| `GET /admin/tps/{tpsID}/qr/print` | The only response carrying `PEMIRA\|S1\|code\|secret`; audit row on each call |
| `GET/POST /admin/tps/{tpsID}/operators`, `DELETE .../operators/{userID}` (also the election-scoped form `/admin/elections/{id}/tps/{tpsID}/operators`, which the frontend uses when an election is active) | Operator accounts are staff accounts (7-day refresh). How an operator's credential is delivered is step 27 and 29's question, not the check-in flow's |
| `GET /admin/tps/{tpsID}/allocation`, `GET /admin/tps/{tpsID}/activity` (also election-scoped) | There is no pre-allocation of voters to stations in this flow; step 27 keeps the response keys the page reads and fills them from `tps_checkins` and `voter_status`: voters checked in here, voted here; activity times from `tps_checkins`. Registered as a deviation. Per-candidate numbers: none before sealing |

### 5.4 Not endpoints, listed so nobody builds them

`/tps/checkin/status`, `/voting/tps/ballots/*`, `.../scan-candidate`, `POST /tps/{tpsID}/checkins`, `/tps-panel/auth/login`, `.../stats`, `.../status`, `.../logs`, `/elections/{id}/tps/monitor`. Unknown paths under `/api/v1` return the standard not-found envelope (step 34).

### 5.5 Secrecy of these endpoints

None returns a candidate together with anything about a voter. The cast response and `GET /voting/tps/status` carry time, method and station only. The route sweep test of step 13 covers them and `tps.rule.no-candidate-in-tps-responses` asserts it for the TPS set against a seed in which every candidate has a recognisable name and id. No log line, audit row or error detail written by these handlers contains `candidate_id`.

### 5.6 Error codes (status in parentheses)

`UNAUTHORIZED` (401), `FORBIDDEN` (403), `TPS_ACCESS_DENIED` (403), `NOT_ELIGIBLE` (403), `TPS_NOT_FOUND` (404), `CHECKIN_NOT_FOUND` (404), `VOTER_NOT_FOUND` (404), `VALIDATION_ERROR` (422), `CANDIDATE_INVALID` (422), `QR_INVALID`, `QR_WRONG_KIND`, `QR_REVOKED`, `QR_EXPIRED` (400), `CHECKIN_EXISTS`, `CHECKIN_NOT_PENDING`, `CHECKIN_NOT_OPEN`, `CHECKIN_EXPIRED`, `CHECKIN_REQUIRED`, `ALREADY_VOTED`, `TPS_INACTIVE`, `TPS_NOT_ENABLED`, `VOTING_NOT_OPEN`, `VOTING_CLOSED`, `ACCOUNT_MISMATCH` (409), `RATE_LIMITED` (429, `Retry-After`), `SERVICE_BUSY` (503, `Retry-After`). Deviations from Go to register in `deviations.md` at step 31: `CHECKIN_NOT_PENDING` 400 to 409; approve and reject exist (404 in Go); `/voters/{voterID}/tps/qr` replaced; QR formats; metadata without `qr_token`; status vocabulary `CHECKED_IN`, `VOTED` replaced by the six states.

## 6. Screens

All voter screens read state from the server; none stores flow state in `sessionStorage` or `localStorage`. The keys `scannedQR`, `votingMode`, `voteData` disappear. A reload on any screen calls `GET /voting/tps/status` and lands on the step the server says (`tps.rule.phone.reload-resumes`). Copy shown is Indonesian, as the existing screens.

### 6.1 Voter screens (step 32)

| Route and view | Shows | Calls | Removed or changed |
|---|---|---|---|
| `/voting-tps` `VotingTPS.tsx` | The static checklist (`tpsInfoChecklist`, kept: it is text, not mock data), election window, and the next action from `GET /voting/tps/status`: no check-in shows "Pindai QR TPS" (to `/voting-tps/scanner`) and "Tunjukkan QR saya ke petugas" (to `/dashboard`); PENDING or APPROVED redirects to validate or vote; `has_voted` redirects to success; not open shows when voting opens or that it closed | `GET /voting/tps/status` | The client-side `navigate('/login')` guard is replaced by the session guard of step 16 |
| `/voting-tps/scanner` `TPSScanner.tsx` | Live camera, a "Mulai kamera" button, the fallbacks of section 10, the station name once recognised | `POST /tps/checkin/scan` on each decoded payload (once; section 10 for the cooldown) | `sessionStorage.setItem('scannedQR')` deleted. `BrowserMultiFormatReader.decodeFromVideoElement` one-shot call replaced by continuous decode (`TPSScanner.tsx:70`); `listVideoInputDevices()` before permission deleted (it returns an empty list on iOS and the screen then wrongly says "no camera"). The scanner reads a voter QR (V1) and answers "ini QR pemilih, pindai QR yang ditempel di TPS" (`QR_WRONG_KIND`) |
| `/voting-tps/validate` `TPSValidation.tsx` | Station name and code; PENDING: "Menunggu persetujuan petugas" with a countdown to the 10-minute deadline and a "Batalkan" button; on APPROVED it advances by itself to `/voting-tps/vote`; REJECTED: the operator's reason and "Check-in lagi"; EXPIRED: section 6.3 text and "Check-in lagi"; CANCELLED (by operator or admin): "Check-in dibatalkan petugas" and "Check-in lagi"; closed: section 6.3 | polls `GET /voting/tps/status` (section 8); `POST /tps/checkin/cancel` | Hardcoded "valid" eligibility (`TPSValidation.tsx:24-27`), `setTimeout` simulation and `scannedQR` reading deleted. A voter with no open check-in is redirected to `/voting-tps` |
| `/voting-tps/vote` `TPSVoting.tsx` | The real candidate list with the plan's existing ballot layout; a countdown to `expires_at` (section 6.3) using the server clock offset; a confirm step; a cast state "Mengirim suara...". The sign-out and station name stay visible | candidates from the public `GET /elections/{electionID}/candidates` (cached at the CDN, step 20); `POST /voting/tps/cast` with `Idempotency-Key`; `GET /voting/tps/status` once on load and for the unknown-outcome check (section 9) | `mockCandidates` import, `setTimeout`, `sessionStorage['voteData']` deleted (`TPSVoting.tsx:5,66,77`). The key lives in `sessionStorage` under `tps-cast-key:<checkin_id>` only so a reload during an unknown outcome reuses it (section 9); it contains no candidate |
| `/voting-tps/success` `TPSSuccess.tsx` | Confirmation only: "Suara Anda telah tercatat", time (`voted_at`), method "TPS", station name. Never a candidate and never a code; after a reload it shows the same, from the server. A "Keluar" button signs out (needed on a borrowed phone, section 7) | `GET /voting/tps/status` | `voteData` reading deleted; no candidate name is rendered here (`TPSSuccess.tsx` today shows the chosen candidate from `sessionStorage`) |
| `/voting-tps/scan-candidate` `VoterQRScanner.tsx` | Nothing: permanent redirect (307 from `next.config`) to `/voting-tps/vote` | none | View and its `/voting-tps/success` navigation with state deleted; `src/styles/VoterQRScanner.css` deleted in step 34 |
| Dashboard QR panel (`DashboardPemilihHiFi.tsx`, not under `/voting-tps` but the source of the voter QR) | The QR from `payload`, refreshed every `refresh_after_seconds` while visible; "QR berlaku sebentar, tunjukkan ke petugas"; a "Buat ulang QR" button; a text explaining the station route; download and print buttons removed (a QR that lives 2 minutes is not printable) | `GET /voters/me/tps/qr`; `POST /voters/me/tps/qr/rotate` | `qr_token.substring(0,10)` display id, `qr-placeholder`, `handleDownloadQR`, `handlePrintQR` for the QR deleted |

### 6.2 Operator screens (step 33)

`tpsId` is carried in the query string of every panel URL and every `navigate()` (for example `/tps-panel/scan-qr?tpsId=7`). `/tps-panel` without `tpsId` calls `GET /tps-panel/assignments`: one station redirects to it, several show a chooser, none shows "Anda belum ditugaskan ke TPS". Access: `TpsPanelGuard` plus the 403 scope check on every call. The store `useTPSPanelStore.tsx` keeps no invented ids or tokens: ids are the server's `checkin.id`; the local `pushHistory`, `pushLog`, `addQueueEntry` and `checkInVoter` placeholders are deleted.

| Route and view | Shows | Calls | Removed or changed |
|---|---|---|---|
| `/tps-panel` `TPSPanelDashboard.tsx` | Station name, code, status, election window; counters (menunggu, boleh memilih, sudah memilih); the OPEN queue with "Setujui" and "Tolak" per PENDING row and "Batalkan" per APPROVED row; the last completed visits; the offline banner and "terakhir diperbarui"; buttons "Pindai QR pemilih" and "Input NIM" | one poll `GET P/checkins?status=OPEN`, plus `GET P/dashboard` and `GET P/stats/timeline` once on load and every 5 minutes; `POST` approve, reject, cancel | Three parallel calls per sync (`useTPSPanelStore.tsx:224-226`) replaced by the single poll. The "Scan voter QR" button navigates with `tpsId` (`TPSPanelDashboard.tsx:44`). `mapStatus` (`CHECKED_IN`, `VOTED`) replaced by the six states. "Keluar" signs out through the session wrapper |
| `/tps-panel/scan-qr` `TPSQRScanner.tsx` | Camera, a manual NIM field, last result | `POST P/checkin/scan`, `POST P/checkin/manual` | Body `{ qr_payload }` or `{ nim }` only (the duplicate alias fields deleted). On success navigates to `/tps-panel/checkin-success?tpsId=..&checkin=<id>` |
| `/tps-panel/checkin-success` `TPSCheckInSuccess.tsx` | The voter's name, NIM, faculty, programme, whether this was created or already open, and the state (APPROVED); auto-return after 4 s | `GET P/checkins/{id}` (so a reload still works) | Reading the last entry from store memory deleted |
| `/tps-panel/detail/:id` `TPSVoterDetail.tsx` | The check-in (`:id` is the check-in id): voter identity, state, created, approved, expiry countdown, actions that fit the state | `GET P/checkins/{id}`; approve, reject, cancel | Store lookup by invented id deleted |
| `/tps-panel/riwayat` `TPSPanelHistory.tsx` | Newest-first list of every check-in of the station with state and times (approved, rejected, cancelled, expired, used), loaded 50 at a time with "Muat lagi", filter by state, search by NIM or name | `GET P/checkins?status=ALL&before=` | The in-memory `history` array and `pushHistory` deleted |
| `/tps-panel/settings` `TPSPanelSettings.tsx` | Read-only station information and hours, operator name, last sync time, "Keluar" | `GET P/dashboard` (already loaded) | "Tutup TPS" (mock) and "Download daftar hadir" (`alert`) deleted. Closing a station is the admin edit (`PUT /admin/tps/{id}`); the attendance list is the admin page's export (step 26) |
| `/tps-panel/mode-voting` `TPSPanelVotingRoom.tsx` | Nothing: redirect to `/tps-panel` keeping the query string | none | View, `tpsVotingCandidates` data and menu entry deleted |
| `/admin/tps/panel` `AdminTPSPanel.tsx` | The same dashboard, queue, scan and manual entry for an ADMIN or SUPER_ADMIN, for the station in `?tpsId=`; a link back to `/admin/tps/{id}` and to `/admin/monitoring` | same endpoints | Same store clean-up. It shows no candidate and no per-candidate number. `AdminTPSDetail.tsx` links to it with `tpsId` (already) |

Nothing on any of these devices carries a candidate (section 11, `tps.rule.panel.*`). The panel route group does not import `src/data/mockCandidates`, `src/data/tpsPanel.ts`, the candidate service or any candidate component, and none of its endpoints can return one.

### 6.3 What the voter sees at expiry and close

- PENDING expired: "Permintaan check-in kedaluwarsa (10 menit). Pindai QR TPS lagi atau tunjukkan QR Anda ke petugas." Button "Check-in lagi" returns to the scanner. The screen switches by itself when the countdown reaches zero (confirmed by the next poll) and also on a reload.
- APPROVED expired, before casting: "Waktu memilih habis (15 menit). Suara Anda belum tercatat. Minta petugas check-in ulang." The vote button is disabled at zero; a cast that still arrives is answered 409 `CHECKIN_EXPIRED` and shows the same text.
- Voting closed while PENDING or APPROVED: "Pemungutan suara telah ditutup. Suara Anda tidak tercatat." No button except back to the dashboard. A checked-in voter who has not cast when voting closes does not vote (plan decision "close wins").
- Rejected: the operator's reason and "Check-in lagi". Cancelled by the operator or an admin: "Check-in dibatalkan petugas." Voted online meanwhile: "Anda sudah memilih" with the confirmation.

## 7. A voter at a station with no working password: getting a code on the day

Reasons it happens: never activated (new import), forgot the password, lost the card. Station operators cannot issue codes (plan: ADMIN and SUPER_ADMIN only, so a compromised or careless operator device cannot mint credentials), and the operator panel never receives, displays or relays a code.

1. The operator checks the voter's identity as usual and tells the committee admin on call (a named ADMIN or SUPER_ADMIN, reachable by phone or chat, listed in the runbook step 36).
2. The admin opens the roll page for the active election, finds the NIM, and issues one code for that single voter: ACTIVATE if the account was never activated (valid 7 days), RESET if it has a password (valid 15 minutes). This is the bulk endpoint `POST /api/v1/admin/elections/{electionID}/voters/activation-codes` with a filter of one voter (step 29) or its single-voter equivalent; the audit row records admin, voter and time.
3. The admin gives the voter the code and the link in one of two ways, in order of preference: the voter walks to the committee desk or the admin walks to the voter and shows the card; or, if the admin is remote, the admin reads or sends the code to the operator, who writes it on a slip and hands it to the voter without keeping it. In both cases the code is single-use and bound to that voter, so a copy is useless afterwards.
4. The voter opens `/reset-password` on their own phone (or a committee phone, below), types the identifier and the code (or follows the card's link, whose fragment carries them), and sets a password. That revokes the voter's sessions.
5. The voter signs in with the new password and continues at `/voting-tps`: scan the station QR, or show the dashboard QR.
6. The RESET code's 15 minutes run from issue, not from the visit: the admin issues it when the voter is ready.

A voter with no smartphone, a dead battery, or a phone without camera can use a committee phone: the operator hands it over, the voter signs in with their own credentials and signs out with "Keluar" on the success screen. This works with this specification unchanged, because the phone is any signed-in browser. A voter with no device and no way to use one cannot vote at the station in this design (the printed ballot path is removed by user decision); the committee's alternatives are the online route or the borrowed phone.

Tests: `tps.rule.day-code-operator-forbidden` (server) and `tps.rule.day-code-visit-e2e` (whole visit, section 11).

## 8. Polling cadence, backoff and cost

The constants live in one file, `src/config/polling.ts`, imported by both devices' code and by the budget tests, so step 36 can tune them in one place.

### 8.1 Phone (voter)

| Situation | Poll | Interval |
|---|---|---|
| PENDING, first 30 s after the check-in | `GET /voting/tps/status` | 3 s |
| PENDING afterwards, until expiry | same | 5 s |
| QR shown on the dashboard, waiting for an operator scan | same | 5 s, only while the QR panel is visible; stops after 3 minutes with "Ketuk untuk memantau lagi" |
| APPROVED (ballot on screen) | none. One `status` on load and one before the cast is not needed (the cast response is authoritative); the countdown runs locally from `expires_at` and the server clock offset | no polling |
| After USED, or any terminal state | none | no polling |

- Pause: when `document.hidden` is true no poll runs; on `visibilitychange` to visible a poll runs at once.
- Failure backoff: on a network error or 5xx the next interval doubles from the current one, capped at 30 s, with plus or minus 20 percent jitter; a success resets it. 429 and 503 honour `Retry-After`. 401 triggers one refresh through the wrapper; if that fails the screen asks to sign in and, after sign-in, `/voting-tps` resumes from the server's state.
- A poll that returns a state change acts at once (approved: advance; rejected, expired, cancelled: show the screen).

### 8.2 Panel (operator)

| Situation | Poll | Interval |
|---|---|---|
| Panel visible and the OPEN queue is not empty, or activity in the last 2 minutes | `GET P/checkins?status=OPEN` | 5 s |
| Visible, idle | same | 15 s |
| Hidden tab | same | 30 s (an operator tablet that went to the background still notices) |
| After the operator's own action | immediate refetch, then the cadence resumes | once |
| `dashboard` and `stats/timeline` | not polled | on load and every 5 minutes |

Backoff as for the phone with a 60 s cap. After 3 consecutive failures the offline banner shows (section 9.2).

### 8.3 Server rules that keep a poll cheap

A polled endpoint (`GET /voting/tps/status`, `GET P/checkins`) runs the `requireAuth` indexed query and one data query, no more, no write, no lock beyond a plain read, no `FOR UPDATE`, no work on the lazy election status (that has its own short transaction elsewhere). Response under 5 KB in ordinary use: a check-in is about 385 bytes, so 5 KB holds about 12 open ones, and a full page of 50 is about 19 KB. Test `tps.rule.poll-endpoints-read-only-bounded`.

### 8.4 Cost per polling-station hour

Assumptions (stated so step 36 can replace them with measurements): 60 voters per station-hour; a median 2-minute wait for approval; one operator panel at its busiest cadence; 8 ms of active CPU and about 15 ms of database time per poll.

| Item | Per voter | Per station-hour |
|---|---|---|
| Station scan or QR issue | 1 | 60 |
| Waiting polls: 10 at 3 s then 18 at 5 s over 2 minutes | 28 | 1,680 |
| Validate load, ballot load check, cast, success load | 4 | 240 |
| Phone total | 33 | 1,980 |
| Panel polls at 5 s, always busy (upper bound) | | 720 |
| Panel actions (create, approve) and their immediate refetch | 2 | 120 |
| Panel dashboard, timeline, history | | about 20 |
| Panel total | | about 860 |
| **Total, one station, one operator device** | | **about 2,850** |
| Same with two operator devices | | about 3,600 |

Design budget: at most 4,000 invocations per station-hour at 60 voters per hour. Over the Hobby month's 1,000,000 invocations, 5 stations running 10 hours is 50 station-hours, about 180,000 (18 percent) at the two-device figure; 20 stations for 10 hours would be 72 percent, so the cadence must be re-read against the real count of stations at step 36. Active CPU: 4,000 polls at 8 ms is 32 s per station-hour, about 27 minutes for 50 station-hours, 11 percent of Hobby's 4 hours. Database connections: each poll holds one pooled connection for about 15 ms, so 4,000 per hour is 1.1 requests per second and about 0.02 concurrent connections on average; a burst of 20 phones at the 3 s cadence plus a panel is about 7 per second, 0.1 concurrent. With `DB_POOL_MAX` 3 per instance through the transaction pooler the number of connections is not the constraint; invocations are. Cold-connection setup after an idle period is the only connection cost worth watching (step 36 measures the first poll after 10 minutes of silence).

Tests: `tps.rule.phone.poll-cost-budget` and `tps.rule.panel.poll-cost-budget` recompute invocations per station-hour from `src/config/polling.ts` and the assumptions above and fail above 4,000; `tps.rule.phone.poll-cadence`, `tps.rule.panel.poll-cadence`, `tps.rule.phone.poll-backoff`, `tps.rule.panel.poll-backoff` and the pause tests drive fake timers.

## 9. Poor or lost connection

### 9.1 Phone

- Offline or failing polls: the current screen stays, a banner "Koneksi terputus, mencoba lagi..." shows, and polling continues on the backoff of 8.1. Nothing is cleared. On reconnection (the `online` event or the next successful poll) one immediate poll runs and the screen follows the server (it may now be APPROVED, EXPIRED or closed). The countdown continues from `expires_at` against the server clock offset recorded at the last response (`now_server ~ server_now_at_last_response + (performance.now() - received_at)`), never against the phone's clock.
- Request timeouts: GET 8 s, POST 15 s. Idempotent POSTs retry on their own: `POST /tps/checkin/scan` (the same station returns the existing row) and `POST /tps/checkin/cancel` retry up to 3 times at 2, 4, 8 s. The cast does not retry blindly; it follows the rule below.
- The cast whose response is lost. The ballot screen generates a UUID v4 key when it first renders for a given check-in and keeps it in `sessionStorage['tps-cast-key:<account_id>:<checkin_id>']` (with the account, because voters share devices; a sign-out leaves it, so that the same voter finds it again). The cast sends that key. If the request ends without a response (timeout, network error, tab backgrounded):
  1. The screen shows "Memeriksa status suara Anda..." and does not offer another choice.
  2. It retries the same request with the same key at 2, 4, 8, 16 s (up to about 2 minutes, only while online).
  3. A 200 shows the success screen. 409 `ALREADY_VOTED` with a confirmation (a different key reached "already voted", or the first attempt did commit) also shows success: the voter's vote is recorded exactly once whichever of the two it was.
  4. If after the retries the outcome is still unknown, the screen shows "Status suara belum pasti" and a "Cek status" button calling `GET /voting/tps/status`; `has_voted: true` shows success, `false` with a still-APPROVED check-in re-enables the vote button with the same key, and a check-in that has expired shows the section 6.3 text.
     The status read takes no lock, so it does not see a cast that has not committed. When the check-in or the voting is over and this tab still holds a key, the phone asks `GET /voting/receipt` before it says anything: `pending: true` (or no answer) keeps "Memeriksa status suara Anda..." or "Status suara belum pasti" on the screen and the key in place, and it asks again on the backoff; only `has_voted: false` with `pending: false` is final, shows the ending and drops the key. A visit without an unanswered cast never makes this request.
  5. A new key is created only when the server has answered that no vote exists for that attempt (a 4xx other than `ALREADY_VOTED`; a 429 is no such answer) or after a new check-in.
  6. A 429, also on the first attempt, is "outcome unknown": the phone sends the same vote with the same key after `Retry-After`, and says how long that is.
  The server side: the key is checked before the check-in (section 5.1) so a retry after commit cannot see `CHECKIN_REQUIRED`; every cast, online too, first takes the voter's cast lock (`lockCastsOf` in `src/server/locks.ts`, an advisory lock before all others) and keeps it until it commits, so a retry after the end of voting that finds the first attempt still uncommitted waits for its outcome instead of answering `VOTING_CLOSED`, and `pending` of the receipt is that lock being held; the voting window is read again once the row locks are held, so an end moved meanwhile counts (test: `tests/integration/server/voting-concurrency.test.ts`). A cast of a voter who has voted, one sent while voting is not open, and a cancel of an ended check-in are answered without the election lock, and one voter's casts never hold it twice at a time, so repeating them cannot hold up a close or a seal (test: `seal-not-delayed.test.ts`); the key's hash is stored on the voter side and no receipt value is stored (plan C12). Tests: `tps.rule.cast-retry-same-key-confirmation`, `tps.rule.cast-retry-different-key-already-voted`, `tps.rule.phone.lost-cast-response-same-key`, `tps.rule.phone.cast-key-survives-reload`, `tps.rule.phone.no-new-key-while-unknown`.
- Session expiry in the middle (15-minute access cookie): the wrapper refreshes once and repeats the request; the cast carries the same key, so the repeat is safe. It also names the same account, so a repeat never goes out for whoever signed in meanwhile.
- Another account signed in in the same browser (409 `ACCOUNT_MISMATCH`): the page and the choice on it are replaced by a notice that the last request was refused because another account signed in, with a button that loads the page anew. The refused request may be a read, or the automatic repeat of a vote that was recorded although its answer was lost, so the notice never says that no vote was recorded: on voter pages it says that a vote sent before may be recorded, and to sign in with one's own account to check. The operator's and admin pages do not mention votes. Markers of an earlier cast without an answer stay, for the voter they belong to.

### 9.2 Operator panel

- Polling failures show an offline banner after 3 consecutive failures, with the time of the last good sync; the queue on screen is shown dimmed and labelled "tidak terbaru". Action buttons stay enabled; an action that fails shows its error and changes nothing locally. No action is queued for later.
- Lost response to approve, reject, cancel or a check-in creation: after an error the panel refetches the queue and shows the server's state. A repeated approve from the same operator is safe by the `acted_by_me` rule (section 5.2); a repeated scan or manual entry for a voter already open at this station returns the existing row (`created:false`), so double-tapping creates nothing new.
- Two operators acting on one row: the second gets 409 `CHECKIN_NOT_PENDING` with `current_status` and `acted_by_me:false`; the panel shows "Sudah diproses oleh <nama petugas>" (name from the row's `approved_by_name`) and removes the card on the next poll, with no error toast.

## 10. Camera permission, HTTPS and iOS Safari

Applies to `/voting-tps/scanner`, `/tps-panel/scan-qr` and `/admin/tps/panel`.

- Secure context. `navigator.mediaDevices.getUserMedia` exists only on HTTPS or `localhost`. Vercel serves HTTPS, so production and previews work; local development on a phone through a LAN address (`http://192.168...`) does not, and the screen then shows "Kamera memerlukan koneksi HTTPS" with the manual alternative instead of failing silently. Dev uses `localhost`, or `next dev --experimental-https` for a phone on the LAN.
- Permissions-Policy. The app's response header sets `Permissions-Policy: camera=(self)` on the three camera routes and `camera=()` everywhere else (step 32 for the voter route, step 33 for the panel routes; a test reads the config). The scanner is never put in a cross-origin iframe.
- User gesture and permission. The first start of the camera is triggered by a visible "Mulai kamera" button (a tap), because iOS Safari needs a gesture to start video playback and a tap is the clearest moment for the permission prompt. Autostart on later visits happens only when `navigator.permissions.query({ name: 'camera' })` is supported and says `granted`; if the query is unsupported or throws (older iOS Safari), the button is shown. Safari may ask again on each page load unless the user chose "Allow" in the site settings; the screen explains this once.
- Do not enumerate devices before permission. `listVideoInputDevices()` returns an empty list on iOS before the user has granted access; the current code (`TPSScanner.tsx:51-55`) turns that into "Tidak ada kamera". Ask `getUserMedia({ video: { facingMode: { ideal: 'environment' } } })` first; use `ideal`, not `exact`, so desktops and front-only devices work.
- Video element: `playsinline`, `muted`, `autoplay` (without `playsinline` iOS opens the video fullscreen; without `muted` autoplay is blocked), `object-fit: cover`.
- Continuous decode. Use the reader's continuous API (`decodeFromConstraints` or `decodeFromVideoDevice`, a callback per frame, `timeBetweenScansMillis` about 250), restricted to QR (`BrowserQRCodeReader`). The one-shot call whose callback never fires is the oracle defect. A decode callback fires `onScan(text)` once, then ignores the same text for 5 s and any text for 1.5 s (cooldown and dedupe), so one visit never double-posts.
- Lifecycle. Stop every track and reset the reader on unmount, on navigation to another screen (the scanner stops before `navigate`), on `visibilitychange` to hidden and on `pagehide`; restart on visible (iOS freezes the camera in the background). Only one stream at a time.
- Torch button only when `track.getCapabilities().torch` is true (not available on iOS Safari).
- Errors and fallbacks:
  - `NotAllowedError` or `PermissionDeniedError`: "Izin kamera ditolak". Instructions per browser (iOS: tap the aA menu in the address bar, Website Settings, Camera, Allow; or Settings, Safari, Camera), a "Coba lagi" button, and the fallbacks below.
  - `NotFoundError`, `NotReadableError`, no secure context, or an in-app browser (WhatsApp, Instagram, Line, Facebook webviews often have no camera access): "Buka halaman ini di Safari atau Chrome" plus the fallbacks.
  - Fallbacks. Voter: "Tunjukkan QR saya ke petugas" (their dashboard QR needs no camera) or give the NIM to the operator. Operator: the manual NIM field on the same screen, always visible, not only after an error.
- Tests: `tps.rule.phone.camera-denied-fallback`, `tps.rule.phone.insecure-context-message`, `tps.rule.phone.ios-video-attributes`, `tps.rule.phone.scanner-continuous-decode-fires`, `tps.rule.phone.no-enumerate-before-permission`, `tps.rule.phone.camera-released-on-leave`, `tps.rule.permissions-policy-camera-voter`, and their `panel.` counterparts.

## 11. Rules and their named tests

Owners: 22 (online engine, QR issue), 27 (admin TPS), 31 (TPS server), 32 (voter-side screens), 33 (operator panel). Side: server, phone, panel. Server tests run on Docker Postgres with the injectable clock (concurrency ones with barriers) and PGlite where no concurrency is involved. Phone and panel tests are component or Playwright tests as stated.

### 11.1 The acceptance rules

| Rule (plan step 19) | Test name | Side | Owner | What it asserts |
|---|---|---|---|---|
| 10-minute PENDING lifetime | `tps.rule.pending-expires-10min` | server | 31 | PENDING approvable at 9:59, refused at 10:00 with `CHECKIN_EXPIRED` and unchanged; status shows EXPIRED without any write |
| 15-minute APPROVED lifetime | `tps.rule.approved-expires-15min` | server | 31 | Cast at 14:59 accepted, at 15:00 refused `CHECKIN_EXPIRED`; the same for an operator-created APPROVED; approving resets the deadline to 15 minutes |
| APPROVED never outlives voting end | `tps.rule.approved-expiry-capped-at-voting-end` | server | 31 | `expires_at = least(+15 min, end time)`; cast after the end refused inside the transaction |
| Expiry is derived on read | `tps.rule.expiry-is-derived-on-read` | server | 31 | status, list and detail show EXPIRED for stale rows and perform no write |
| What the voter sees at PENDING expiry | `tps.rule.phone.pending-expired-screen` | phone | 32 | text and button of 6.3, by countdown and by reload |
| What the voter sees at APPROVED expiry | `tps.rule.phone.approved-expired-screen` | phone | 32 | vote button disabled at zero, text of 6.3, cast refusal shows it too |
| Countdown uses the server clock | `tps.rule.phone.countdown-uses-server-clock` | phone | 32 | with a phone clock 5 minutes off, the countdown matches `expires_at` against `server_now` |
| Stale check-in never blocks a new one | `tps.rule.stale-never-blocks-new-checkin` | server | 31 | stale PENDING and stale APPROVED rows, then check in by T1, T2 and T3 each: no 409, old row EXPIRED, one open row; also with 20 concurrent creations |
| Voter cancels | `tps.rule.voter-cancel-pending` and `tps.rule.voter-cancel-approved` | server | 31 | each ends CANCELLED, a new check-in is possible at once; cancel of another voter's id is 404 |
| Cancel is safe to repeat and refuses a terminal row | `tps.rule.cancel-idempotent-and-terminal-conflict` | server | 31 | second cancel 200; cancel of USED, REJECTED, EXPIRED is 409 |
| Voter cancel button | `tps.rule.phone.cancel-button` | phone | 32 | offered in PENDING and APPROVED, confirms, then offers "Check-in lagi" |
| Online cast cancels an open check-in | `tps.rule.online-cast-cancels-open-checkin` | server | 22 | PENDING and APPROVED both end CANCELLED (`cancelled_by` ONLINE_CAST) in the vote's transaction; a following station cast is `ALREADY_VOTED` |
| Close expires all open check-ins | `tps.rule.close-expires-all-open` | server | 31 (drives step 23's close action) | after close every PENDING and APPROVED row is EXPIRED, none is USED afterwards, a cast racing the close ends with at most one vote and a consistent row |
| Close while approved, what the voter sees | `tps.rule.phone.closed-while-approved-screen` | phone | 32 | closed text of 6.3 on the next poll and on a cast attempt |
| One open check-in per voter | `tps.rule.one-open-checkin-per-voter` | server | 31 | 50 parallel scans from one voter: exactly one open row; another station is 409 `CHECKIN_EXISTS`; the unique index never surfaces as a 500 |
| Two operators, second gets 409 | `tps.rule.second-operator-gets-409` | server | 31 | approve vs approve, approve vs reject, reject vs reject, approve vs cancel, with barriers: exactly one 200, the other 409 `CHECKIN_NOT_PENDING` or `CHECKIN_NOT_OPEN` with `current_status`; no deadlock error |
| Second operator, what the panel shows | `tps.rule.panel.second-operator-409-ui` | panel | 33 | "Sudah diproses oleh ...", the card leaves on the next poll, no error toast |
| Check-in refused for a voter who already voted | `tps.rule.checkin-refused-after-voted` | server | 31 | T1, T2, T3 all 409 `ALREADY_VOTED` after an online vote and after a station vote; approve of a row whose voter voted is refused |
| Same rule on the devices | `tps.rule.phone.voted-voter-scan-message` and `tps.rule.panel.manual-voted-message` | phone, panel | 32, 33 | "Anda sudah memilih" with the confirmation; "Pemilih sudah memberikan suara" on manual and scan |
| Polling cadence on the phone | `tps.rule.phone.poll-cadence` | phone | 32 | 3 s then 5 s, none in APPROVED and terminal states, none while hidden, immediate poll on visible |
| Polling cadence on the panel | `tps.rule.panel.poll-cadence` | panel | 33 | 5 s busy, 15 s idle, 30 s hidden, immediate after an action |
| Backoff on the phone | `tps.rule.phone.poll-backoff` | phone | 32 | doubling to 30 s, jitter within 20 percent, reset on success, honours `Retry-After` |
| Backoff on the panel | `tps.rule.panel.poll-backoff` | panel | 33 | doubling to 60 s, offline banner after 3 failures |
| Cost per polling-station hour | `tps.rule.phone.poll-cost-budget` and `tps.rule.panel.poll-cost-budget` | phone, panel | 32, 33 | constants imply at most 4,000 invocations per station-hour at 60 voters per hour (8.4) |
| Poll endpoints stay cheap | `tps.rule.poll-endpoints-read-only-bounded` | server | 31 | at most 2 statements, 0 writes, no row lock, response under 5 KB |
| Poor or lost connection, phone | `tps.rule.phone.offline-keeps-state` and `tps.rule.phone.reconnect-resumes` | phone | 32 | banner, state kept, one immediate poll on reconnect, the screen follows the server |
| Lost cast response | `tps.rule.phone.lost-cast-response-same-key` | phone | 32 | response dropped after commit: retries with the same key, shows success, one vote exists (with the server tests below) |
| | `tps.rule.cast-retry-same-key-confirmation` | server | 31 (engine of 22) | drop after commit, retry with the same key returns the confirmation (time, method, station) and no candidate; exactly one vote |
| | `tps.rule.cast-retry-different-key-already-voted` | server | 31 | a different key gets `ALREADY_VOTED` with the same confirmation |
| | `tps.rule.cast-idempotency-before-checkin-check` | server | 31 | a retry after USED, and after the original `expires_at`, returns the confirmation, not `CHECKIN_REQUIRED` or `CHECKIN_EXPIRED` |
| | `tps.rule.phone.cast-key-survives-reload` and `tps.rule.phone.no-new-key-while-unknown` | phone | 32 | reload mid-uncertainty reuses the key; no second key is made until the server says no vote exists |
| Poor or lost connection, panel | `tps.rule.panel.offline-banner` and `tps.rule.panel.lost-approve-response-reconciles` | panel | 33 | banner and dimmed queue; a repeated approve after a lost response is treated as done by `acted_by_me`; a repeated scan creates nothing |
| Camera permission, HTTPS, iOS Safari (phone) | `tps.rule.phone.camera-denied-fallback`, `tps.rule.phone.insecure-context-message`, `tps.rule.phone.ios-video-attributes`, `tps.rule.phone.scanner-continuous-decode-fires`, `tps.rule.phone.no-enumerate-before-permission`, `tps.rule.phone.camera-released-on-leave` | phone | 32 | each as in section 10 (continuous decode asserted with a fake reader that emits several frames) |
| Camera (panel) | `tps.rule.panel.camera-denied-fallback-manual`, `tps.rule.panel.insecure-context-message`, `tps.rule.panel.scanner-cooldown-dedupe` | panel | 33 | manual NIM field always visible; one decode never posts twice |
| Camera header | `tps.rule.permissions-policy-camera-voter` and `tps.rule.permissions-policy-camera-panel` | phone, panel | 32, 33 | the response headers of the three routes allow `camera=(self)` and every other route denies it |
| Nothing on the operator's device carries a candidate | `tps.rule.no-candidate-in-tps-responses` | server | 31 | every panel endpoint and every voter TPS endpoint, as every role, against a seed with recognisable candidate names and ids: no response contains a candidate field, name or id |
| | `tps.rule.panel.no-candidate-in-bundle` | panel | 33 | the build's import graph for `(tps-panel)` and `/admin/tps/panel` contains no candidate module, mock candidate data or candidate service |
| | `tps.rule.panel.no-candidate-in-traffic` | panel | 33 (Playwright, whole visit) | every response body and every storage value seen by the operator's browser context over a complete visit contains none of the seeded candidate names or ids |

### 11.2 Further rules this specification introduces

| Rule | Test name | Side | Owner |
|---|---|---|---|
| A cast needs an APPROVED, unexpired check-in at the station | `tps.rule.cast-requires-approved-unexpired-checkin` | server | 31 |
| USED is set in the vote's transaction; a USED row and a TPS vote exist together | `tps.rule.cast-marks-used-same-tx` | server | 31 |
| Every ordered pair of creation, approve, reject, cancel, cast, online cast, blacklist, close completes without a deadlock error in both interleavings (the plan's step 31 matrix) | `tps.rule.lock-order-pairs` | server | 31 |
| An operator of station A cannot act on station B (every panel endpoint, 403) | `tps.rule.operator-scope-station` | server | 31 |
| Check-in attempts are throttled before QR verification | `tps.rule.checkin-throttled` | server | 31 |
| Approvals, rejections, cancellations and check-in creations write audit rows without any candidate | `tps.rule.audit-rows-for-checkin-actions` | server | 31 |
| One voter QR format; dashboard payload accepted by the operator scan | `tps.rule.voter-qr-single-format` | server | 22 (issue and parse) |
| Voter QR lifetime 120 s, refused after | `tps.rule.voter-qr-lifetime-120s` | server | 22 |
| Voter QR rotation: refreshed payloads differ, `rotate` kills outstanding ones | `tps.rule.voter-qr-rotation` | server | 22 |
| Tampered mac, other election, wrong kind, legacy `vqr_` refused | `tps.rule.voter-qr-tampered-or-wrong-kind-refused` | server | 31 |
| Dashboard QR refreshes every 90 s while visible and stops while hidden | `tps.rule.phone.voter-qr-refreshes` | phone | 32 |
| Revoked station QR refused at scan, by T1 | `tps.rule.station-qr-revoked-scan-refused` | server | 31 |
| Station QR rotation revokes the old QR and keeps rows already PENDING | `tps.rule.station-qr-rotate-revokes-old` | server | 27 |
| Station QR secret returned by the print endpoint only, ADMIN and SUPER_ADMIN only, audited | `tps.rule.station-qr-secret-admin-only` | server | 27 |
| A station cannot be deleted once voting has opened; duplicate code is 409 | `tps.rule.station-delete-and-duplicate` | server | 27 |
| Operators cannot issue codes | `tps.rule.day-code-operator-forbidden` | server | 31 |
| A whole day-of-code visit: voter without a password, admin issues a code for the one NIM, voter sets a password on the phone, signs in, shows the QR, operator scans, vote | `tps.rule.day-code-visit-e2e` | phone and panel | 33 (a fifth scenario beyond the four the plan lists) |
| No flow state in `sessionStorage` besides the cast key; no mock imports | `tps.rule.phone.no-session-storage-state` and `tps.rule.phone.no-mock-candidates` | phone | 32 |
| Reload on any voter screen resumes at the right step | `tps.rule.phone.reload-resumes` | phone | 32 |
| Success shows confirmation only, with a "Keluar" button | `tps.rule.phone.success-shows-confirmation-only` | phone | 32 |
| `/voting-tps/scan-candidate` redirects to the ballot | `tps.rule.phone.scan-candidate-redirects` | phone | 32 |
| `tpsId` is in every panel navigation and the scan button | `tps.rule.panel.tpsid-carried` | panel | 33 |
| The store invents no ids or tokens; history is the server's | `tps.rule.panel.no-local-invented-ids` and `tps.rule.panel.history-real` | panel | 33 |
| The voting room is gone from navigation and its route redirects | `tps.rule.panel.voting-room-gone` | panel | 33 |

## 12. Obligations handed to other steps

- Step 10 (schema, delivered in `db/migrations/0001_init.sql`): `tps_checkin_status` enum with the six values and the partial unique index `ux_tps_checkins_one_open` of C15; `expires_at`, `ended_at`, `used_at`, `cancelled_by`, `source`, `approved_by_id`, `rejected_by_id`, `rejection_reason`; `tps_qr` (`secret` text, `is_active`) and the composite `tps_checkins_qr_fkey`; `voter_tps_qr` (election, voter, `secret` text, `rotated_at`); `elections.admin_closed_at`; station-to-election composite references (C16). No candidate column anywhere in these tables.
- Step 13: lock helpers named after the lock-table rows (create check-in, act on check-in, cast, close), the injectable clock, the throttle bucket `tps_checkin`.
- Step 22 (built): voter QR issue, rotate and parse (`src/server/voting/voter-qr.ts`; `verifyVoterQr` for the operator scan), `recordVote` in `src/server/voting/cast.ts` for the station cast, the `Idempotency-Key` carrier shared by both casts, online-cast cancellation of open rows, `GET /voting/receipt`.
- Step 23: the close action calls the shared `expireOpenCheckins(tx, electionId, now)` under its exclusive lock.
- Step 26: blacklist and eligibility endpoints call the shared `cancelOpenCheckins(tx, electionId, voterId, 'ADMIN')`.
- Step 27: the admin endpoints of 5.3, station QR rules of section 4, deviations registered.
- Step 31, 32, 33: the tests of section 11; deviations of 5.6 registered; `docs/parity/not-ported.md` entries of 1.1 recorded in step 34.

## 13. Open points for the reviewer

1. Expiry persistence points (T12, T13) are shared functions rather than one endpoint each; section 2.4 explains why and asks momus to accept it.
2. The station QR secret is stored readable so the committee can reprint a poster. If that is not acceptable, the alternative is to store only a hash and make rotation the only way to get a new print, which costs a reprint of every poster on any loss.
3. Step 33's acceptance lists four e2e scenarios; `tps.rule.day-code-visit-e2e` is a fifth.
4. `Idempotency-Key` as a header: confirmed by step 22, the online cast uses it.
5. The 4,000 invocations per station-hour budget and the per-poll CPU and database figures are assumptions, to be replaced by step 36's measurements; the constants are in one file for that reason.
6. A voter with no usable device at all cannot vote at a station once the printed ballot is removed; the committee phone is the supported answer.
