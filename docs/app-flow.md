# How PEMIRA works

Start here if you are new to the project. This page follows one election from setup to results: who does what, on which
screen, and which code is behind it. The screens are in Indonesian, so buttons are quoted as they appear.

## Try it on your computer first

You need Node 24 and pnpm, nothing else. This uses a local database, never the real one.

```bash
pnpm install
pnpm db:reset --seed   # made-up data, with one election that is open for voting
pnpm dev               # http://localhost:3000
```

| Sign in as | Where | User name |
|---|---|---|
| Voter (student) | `/login` | `2000000001` |
| Admin | `/admin/login` | `admin.fixture` |
| Station operator | `/admin/login` | `operator.tps1` |

All three use the password `local-dev-only`. A voter can vote once; run `pnpm db:reset --seed` again to start over (stop `pnpm dev`
first). Use different browsers or a private window to be two people at once, because the tabs of one browser share a session.

## Words you will meet

| Word | Meaning |
|---|---|
| DPT | The voter list of an election |
| TPS | A polling station |
| Panitia | The election committee; they use the admin pages |
| Check-in | A voter's visit to a station, which an operator approves |
| Segel (seal) | The final step after voting: votes are shuffled and locked, and results appear |

## Who can do what

| Person | Role in the code | Starts at | Can |
|---|---|---|---|
| Visitor | none | `/` | Read the candidates, the schedule and the final results |
| Voter | `STUDENT`, `LECTURER`, `STAFF` | `/dashboard` | Vote once, online or at a station |
| Station operator | `TPS_OPERATOR` | `/tps-panel` | Check voters in, at their own station only |
| Admin | `ADMIN`, `SUPER_ADMIN` | `/admin` | Run the election, and use the operator screens |

`src/config/access.ts` is the one table of who may open which page. `src/proxy.ts` uses it to redirect people, and every API route
checks the session again with `requireAuth`.

## The whole election

```mermaid
flowchart TD
    A["Admin creates the election<br/>/admin/pengaturan"] --> B["Schedule, voting mode, candidates, stations"]
    B --> C["Admin imports the voter list<br/>/admin/dpt/import"]
    C --> D["Admin issues activation codes and hands them out"]
    D --> E["Voter sets a password with the code<br/>/reset-password"]
    E --> F["Voting opens at the scheduled start"]
    F --> G["Vote online<br/>/voting"]
    F --> H["Vote at a station<br/>/voting-tps"]
    G --> I["Voting ends"]
    H --> I
    I --> J["Votes are sealed"]
    J --> K["Results are public<br/>/hasil"]
```

### Election phases

| Phase | Status | What matters |
|---|---|---|
| Pendaftaran, Verifikasi Berkas, Masa Kampanye, Masa Tenang | `DRAFT` (test data also has `REGISTRATION`, `VERIFICATION`, `CAMPAIGN`, `QUIET_PERIOD`) | Prepare. The voting mode can still change |
| Voting | `VOTING_OPEN` | Votes are accepted. The mode is fixed, and candidates can't be deleted or withdrawn |
| Ended | `VOTING_CLOSED` | No more votes. The committee can still extend for one hour, unless an admin closed voting by hand |
| Sealed | `sealed_at` is set | Final. Nothing can be reopened, and results are public |

**Voting opens and ends by the schedule.** There is no background timer: the first visit, vote or check-in at or after the start opens it.
The end time is checked with every vote, so a late vote is refused even if the stored status is old. The rule is in
`src/server/election/phase.ts`.

"Buka Voting Sekarang" under Pengaturan is a backup. It works only between the scheduled start and end. So a voting start in the schedule
is a promise: once it passes, voting is open, the mode is fixed and candidates can't be deleted.

**Postponing?** Save a later start. If voting has already opened but nobody has voted, the election goes back to `DRAFT` and opens at the
new start. After the first vote a later start only pauses voting until then. Never use "Tutup Voting Sekarang" to postpone: it seals the election for good.

## 1. Set up (admin)

1. **Create the election** under Pengaturan with "Buat & Aktifkan". The active election is the one the admin and voter pages show.
2. **Set the schedule and mode** in the tabs "Tahapan & Jadwal" and "Mode Pemilihan": online, stations, or both.
3. **Add candidates** under Kandidat and publish them. Voters see only published or approved ones.
4. **Add stations** under TPS, with an operator account for each. Print the station's QR and put it on the wall.
5. **Import the voter list** under DPT, "+ Import DPT". You see a preview before anything is saved.
   Columns and rules: [import-format.md](import-format.md).

## 2. Activate an account (voter)

Importing creates an account without a password, so nobody can sign in by knowing a student number.

```mermaid
sequenceDiagram
    actor A as Admin
    actor V as Voter
    participant S as Server
    A->>S: Issue activation codes (DPT page)
    S-->>A: Codes, shown once, as cards or CSV
    A->>V: Hand over the code
    V->>S: /reset-password: number, code, new password
    S-->>V: Password saved
    V->>S: /login
    S-->>V: Dashboard
```

- An activation code works once and lasts 7 days. The database keeps only a hash, so a lost code is replaced, not looked up.
- **Forgot the password?** An admin issues a single code from the voter's page. It lasts 15 minutes.
- `/register` only explains this. Nobody can register themselves.

## 3a. Vote online

1. On the dashboard, start voting. This opens `/voting`.
2. Pick a candidate and confirm.
3. Press "LANJUT KE TTD". **The vote is recorded at this moment.**
4. Sign on the screen and press "KIRIM SUARA SAH". This stores the signature only. If the voter leaves before signing, the vote still counts.
5. The confirmation shows the time and method, never the candidate.

If the connection drops, the page sends the same vote again with the same `Idempotency-Key`, so it can't count twice.

## 3b. Vote at a station

The voter uses their own phone. There is no paper ballot. A visit can start in three ways:

| Start | Then |
|---|---|
| The voter scans the station's QR | The operator checks their identity and presses "Setujui" |
| The operator scans the QR on the voter's dashboard | Approved at once |
| The operator types the voter's number | Approved at once |

```mermaid
stateDiagram-v2
    [*] --> PENDING: voter scans the station QR
    [*] --> APPROVED: operator scans or types
    PENDING --> APPROVED: operator approves
    PENDING --> REJECTED: operator rejects
    PENDING --> EXPIRED: 10 minutes, or voting ends
    PENDING --> CANCELLED: voter cancels
    APPROVED --> USED: voter sends the vote
    APPROVED --> EXPIRED: 15 minutes, or voting ends
    APPROVED --> CANCELLED: voter or operator cancels
```

- After approval the voter's phone moves to the ballot by itself. The operator never sees the choice.
- After a rejection, a cancellation or an expiry, the voter can check in again.
- Voting online cancels an open check-in. Blocking a voter does too.
- **When voting closes, a voter who was approved but hasn't sent their vote can no longer vote.**

Every rule, screen and error code: [tps-flow.md](tps-flow.md).

## 4. Close, seal, results

```mermaid
flowchart LR
    A["Scheduled end passes"] --> B["Up to one hour:<br/>the committee can extend"]
    B --> C["'Segel Suara Sekarang',<br/>or automatic after the hour"]
    D["'Tutup Voting Sekarang'"] --> E["Closes and seals in one step"]
    C --> F["Results on /hasil"]
    E --> F
```

- Sealing first checks that the number of votes equals the number of people who voted. If not, nothing is sealed and admins see a warning.
- An election that ended without a single vote is never sealed automatically. An admin seals it or moves the schedule.
- "Automatic" means the next time someone opens the results after the hour. A daily job for this exists in the code, but it isn't
  scheduled yet.
- The election can be archived only after sealing.
- If closing hangs, follow [closing-voting.md](closing-voting.md).

## Rules that must never break

Keep these in mind when you change code. Tests guard each of them.

1. **One vote per person**, across online and station voting.
2. **Nobody can link a voter to a choice.** The `votes` table holds no voter, no account and no exact time, only the day. Don't add
   anything to it, to a log, or to an audit row that could make the link.
3. **No candidate counts before sealing**, for anyone, admins included. Monitoring shows only how many people have voted.
4. **Small groups are hidden.** A station, or online voting, with fewer than 5 votes is merged with others in the results. With fewer
   than 5 votes in the whole election, no candidate counts are shown at all. Overall totals are otherwise exact.
5. **Blocking a voter doesn't remove a vote they already cast.** It stops them from signing in and voting.

## Where the code is

| Part | Pages | Server |
|---|---|---|
| Sign-in and sessions | `src/views/LoginMahasiswa.tsx`, `AdminLogin.tsx` | `src/server/auth/` |
| Activation codes | `src/views/ResetPassword.tsx`, `src/components/admin/ActivationCodes.tsx` | `src/server/auth/account-codes.ts`, `src/server/roll/activation.ts` |
| Voter list and import | `src/views/AdminDPT*.tsx` | `src/server/roll/` |
| Online voting | `src/views/VotingOnline.tsx` | `src/server/voting/cast.ts` |
| Station, voter's phone | `src/views/VotingTPS.tsx`, `TPSScanner.tsx`, `TPSValidation.tsx`, `TPSVoting.tsx`, `TPSSuccess.tsx` | `src/server/voting/tps-cast.ts`, `src/server/tps/checkin.ts` |
| Station, operator | `src/views/TPSPanel*.tsx`, `TPSQRScanner.tsx` | `src/server/tps/panel.ts` |
| Phases, closing | `src/views/AdminElectionSettings.tsx` | `src/server/election/` |
| Seal and results | `src/views/ElectionResults.tsx` | `src/server/results/` |

A request goes from the page (`src/app/**/page.tsx`, which shows a view from `src/views/`) through `src/utils/apiClient.ts` to a route
in `src/app/api/v1/`, which checks the session and calls `src/server/`. Only `src/server/` talks to the database.

To see a whole flow in action, read the browser tests in `tests/e2e/next/`, for example `10-voter-online-vote.spec.ts` and
`20-tps-checkin-and-vote.spec.ts`.
