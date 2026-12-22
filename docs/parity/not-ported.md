# Not ported (plan step 34)

The routes of the Go API, and the pages of the legacy SPA, that have no counterpart in `pemira-next`, each with the
decision and its replacement. Numbers are those of `endpoint-matrix.md` section 10; deviation ids are those of
`deviations.md`. Any path listed here, like any other unknown path under `/api/v1`, answers 404 with the standard
envelope `{ "code": "NOT_FOUND", "message": "Tidak ditemukan." }` (`src/app/api/v1/[...path]/route.ts`).

`tests/contract/not-ported.test.ts` checks this table: every Go route of the matrix has a handler or exactly one row
here, never both. Port a route: add its handler and delete its row.

## Routes

<!-- not-ported:begin -->

| # | Method | Route | Matrix | Decision | Instead | Deviation |
|---|---|---|---|---|---|---|
| 12 | POST | `/auth/register/student` | used | Self-registration: accounts come from the committee's roll import (user decision) | Roll import, then `POST /auth/set-password` with an activation code; `/register` explains it | DEV-A1 |
| 13 | POST | `/auth/register/lecturer-staff` | used | As #12 | As #12 | DEV-A2 |
| 20 | GET | `/elections/current-for-registration` | unused | Part of self-registration | - | DEV-C4 |
| 38 | POST | `/voters/me/elections/{electionID}/register` | unused | Self-enrolment: the committee keeps the roll | Roll import or `POST /admin/elections/{electionID}/voters` | DEV-W3 |
| 17 | POST | `/auth/reset-password` | used | A NIM alone must never reset a password (fix (a)) | `POST /auth/set-password` with a reset code from `POST /admin/voters/{voterID}/reset-code` | DEV-A9 |
| 16 | GET | `/auth/logout-page` | unused | A page served by the API, no caller | `POST /auth/logout` | - |
| 18 | POST | `/tps-panel/auth/login` | unused | A second sign-in for the panel, no caller | `/admin/login` and the common session | - |
| 24 | GET | `/elections/{electionID}/qr-codes` | used | Candidate QR codes belong to the printed ballot, which is removed; the Go body also carried votes per candidate | - | DEV-C3 |
| 91 | POST | `/admin/elections/{electionID}/candidates/{candidateID}/qr/generate` | used | As #24 | - | DEV-K6 |
| 47 | POST | `/voting/tps/ballots/parse-qr` | unused | Printed ballot QR removed | `POST /voting/tps/cast` | - |
| 48 | POST | `/voting/tps/ballots/cast-from-qr` | unused | Printed ballot QR removed | `POST /voting/tps/cast` | DEV-X8 |
| 161 | POST | `/tps/{tpsID}/checkins/{checkinID}/scan-candidate` | unused | An operator never scans or sees a ballot | The voter votes on their own phone after check-in | DEV-X9 |
| 40 | GET | `/voters/{voterID}/tps/qr` | used | Go's `vqr_` code was refused by Go's own scanner | `GET /voters/me/tps/qr` (one short-lived format) | DEV-V1 |
| 41 | POST | `/voters/{voterID}/tps/qr` | unused | As #40 | `POST /voters/me/tps/qr/rotate` | DEV-V18 |
| 43 | GET | `/tps/checkin/status` | unused | Duplicate | `GET /voting/tps/status` | - |
| 162 | POST | `/tps/{tpsID}/checkins` | unused | A second, simpler operator check-in | `POST /admin/elections/{electionID}/tps/{tpsID}/checkin/scan` and `.../manual` | - |
| 148 | GET | `/admin/elections/{electionID}/tps/{tpsID}/stats` | unused | Duplicate | `.../tps/{tpsID}/dashboard` | - |
| 149 | GET | `/admin/elections/{electionID}/tps/{tpsID}/status` | unused | Duplicate | `.../tps/{tpsID}/dashboard` | - |
| 155 | GET | `/admin/elections/{electionID}/tps/{tpsID}/logs` | unused | Duplicate | `.../tps/{tpsID}/checkins` | - |
| 56 | POST | `/admin/elections/{electionID}/open-voting` | alias | Alias without a caller | `.../actions/open-voting` | - |
| 57 | POST | `/admin/elections/{electionID}/close-voting` | alias | Alias without a caller | `.../actions/close-voting` | - |
| 71 | GET | `/admin/elections/{electionID}/tps` | unused | Election-scoped copy of the station admin, no caller | `GET /admin/tps` | - |
| 72 | POST | `/admin/elections/{electionID}/tps` | unused | As #71 | `POST /admin/tps` | - |
| 73 | GET | `/admin/elections/{electionID}/tps/{tpsID}` | unused | As #71; Go never routed to it | `GET /admin/tps/{tpsID}` | - |
| 74 | PUT | `/admin/elections/{electionID}/tps/{tpsID}` | unused | As #73 | `PUT /admin/tps/{tpsID}` | - |
| 75 | DELETE | `/admin/elections/{electionID}/tps/{tpsID}` | unused | As #73 | `DELETE /admin/tps/{tpsID}` | - |
| 76 | GET | `/admin/elections/{electionID}/tps/{tpsID}/qr` | unused | As #73 | `GET /admin/tps/{tpsID}/qr` | - |
| 77 | POST | `/admin/elections/{electionID}/tps/{tpsID}/qr/rotate` | unused | As #73 | `POST /admin/tps/{tpsID}/qr/rotate` | - |
| 78 | GET | `/admin/elections/{electionID}/tps/{tpsID}/qr/print` | unused | As #73 | `GET /admin/tps/{tpsID}/qr/print` | - |
| 112 | GET | `/admin/elections/{electionID}/tps/monitor` | unused | Go never routed to it, and its query read the time of each vote | `GET /admin/monitoring/live-count/{electionID}` | - |
| 92 | POST | `/admin/elections/{electionID}/voters/import` | unused | One multipart request of up to 10 MB does not fit the host's request limit, and it wrote without a preview | `.../voters/import/upload-url`, `/preview`, `/commit` | DEV-I1 |
| 103 | GET | `/admin/elections/{electionID}/analytics/dashboard` | unused | Analytics: no caller, and the queries join votes to voters or read votes during voting | `GET /elections/{electionID}/results` after the seal; turnout from the live count | - |
| 104 | GET | `/admin/elections/{electionID}/analytics/timeline/votes` | unused | As #103 | As #103 | - |
| 105 | GET | `/admin/elections/{electionID}/analytics/timeline/candidates` | unused | As #103 | As #103 | - |
| 106 | GET | `/admin/elections/{electionID}/analytics/timeline/turnout` | unused | As #103 | As #103 | - |
| 107 | GET | `/admin/elections/{electionID}/analytics/heatmap/faculty-candidate` | unused | As #103 | As #103 | - |
| 108 | GET | `/admin/elections/{electionID}/analytics/cohort-breakdown` | unused | As #103 | As #103 | - |
| 109 | GET | `/admin/elections/{electionID}/analytics/peak-hours` | unused | As #103 | As #103 | - |
| 110 | GET | `/admin/elections/{electionID}/analytics/voting-velocity` | unused | As #103 | As #103 | - |
| 111 | GET | `/admin/elections/{electionID}/analytics/by-faculty` | unused | Analytics, no caller | - | - |
| 131 | GET | `/admin/monitoring/summary` | unused | Duplicate, no caller | `GET /admin/monitoring/live-count/{electionID}` | - |
| 133 | GET | `/admin/monitoring/participation/{electionID}` | unused | Duplicate, no caller | `GET /admin/monitoring/live-count/{electionID}` | - |
| 2 | ANY | `/metrics` | unused | A Prometheus endpoint has no scraper on the new host | Runtime logs and `admin_audit_log` | - |
| 3 | GET | `/ws/{channel}` | unused | WebSocket push, no caller | The pages poll | - |

<!-- not-ported:end -->

## Calls the legacy frontend made to a route Go never had

| Call | Decision |
|---|---|
| `GET /admin/voters/{voterID}` | Not added: 404 is what the caller expects (DEV-P3) |
| `GET /voters/register/check/{type}/{identifier}` | Not added: part of self-registration; the client function is deleted |

`POST .../checkins/{checkinID}/approve` and `/reject`, also missing in Go, exist now (DEV-X5, DEV-X6).

## Stubs

`GET /voting/tps/status` and `GET /voting/receipt` answered fixed bodies in Go. Both are ported as real endpoints and
so are not in the table above.

## Pages and controls

| What | Decision |
|---|---|
| `/voting-tps/scan-candidate` | Removed with the printed ballot; redirects to `/voting-tps/vote` |
| `/tps-panel/mode-voting` | The simulated voting room is removed; redirects to `/tps-panel` |
| `/demo` | Removed in step 34: it listed invented accounts, passwords and one-time codes that no database holds. It renders the landing page like any unknown URL |
| Controls that claimed to do something and did not | Removed in step 34, see below |

Controls removed in step 34, because no server function stood behind them:

- `/admin/dpt/{id}`: "Reset Status Suara" and "Nonaktifkan Pemilih", which only showed a "(simulasi)" message.
- `/admin/tps/{id}`: "Export Daftar Hadir TPS (CSV/PDF)" and "Export Log Aktivitas TPS".
- `/admin/monitoring`: "Export Data", the "Live Count Publik" switch, the faculty and station filters, "Detail Fakultas" and "Lihat Log Lengkap"; the fixed "Mode: Online + TPS" and "Aktif" labels.
- `/admin`: "Lihat detail per fakultas", "Lihat Log Lengkap", the invented five-minute trend, and the fixed "Status Server" and "Data Sinkronisasi" values.
- `/admin/pengaturan`: the login URL, session limit, one-device, location, station count and check-in fields next to "Simpan Pengaturan Mode", which that button never sent.
- Admin header: the fixed "Status Voting Aktif" and "Mode Online + TPS".
- `/dashboard`: the profile button in the header, which did nothing (the bottom navigation has "Profil").
- Footer: "Kebijakan Privasi" and "Syarat & Ketentuan", links to pages that do not exist.

"Arsipkan" on `/admin/kandidat` changed the browser's copy only. It now saves the status through the existing
`PUT /admin/elections/{electionID}/candidates/{candidateID}`.
