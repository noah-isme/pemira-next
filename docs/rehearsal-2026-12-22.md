# Rehearsal of 2026-12-22 (plan step 36)

A made-up election with 200 invented voters, played through the public API of the private preview (commit `92abd55`)
against the real, otherwise empty Supabase project. Tools: `scripts/rehearsal/`. Its files are deleted.

## Result

- 183 voters voted: 112 online, 44, 24 and 3 at three stations. Every count matches the script.
- Voting opened by itself at the scheduled start. Every forbidden action was refused: a second vote in any combination,
  early and late votes, a blacklisted voter, another station's operator, old QR codes, foreign sites.
- `verify`: 44 of 44 checks passed. No stored or published value links a voter to a vote; the station with 3 votes is
  published only together with another one.
- The first real backup and restore: 30 tables, 3,650 rows and 115 files, all checksums right. 3.5 minutes, 0.9 MB.

## Load

| | 200 voters in 60 s | 400 voters in 60 s |
|---|---|---|
| requests | 4,493 | 8,585 |
| server errors | 0 | 0 |
| new votes / repeats of the same ballot | 60 / 57 | 0 / 240 |
| a vote request, half / 95 % are faster than | 238 / 269 ms | 226 / 265 ms |
| the ballot page, half / 95 % | 217 / 243 ms | 217 / 253 ms |
| database connections at most | 25 | 29 |
| signed in within the minute | 40 | 20 (57 locked out for minutes) |

**Only 60 new votes were cast under load**, all in the first run. The vote times mix new votes and repeats, and a repeat is
less work. Still, only 5 % of the first run's 117 requests took longer than 269 ms, so at least 54 of the 60 new votes were
faster than that. The second run shows how reading, polling and repeats hold up at 400, not 400 new votes.

Times include the way from Indonesia to Dublin and back, about 0.2 s. Only sign-in is slow, because of the app's own limits.

## Use of the free plans

One election with 200 voters needs 3 % of the function calls, 6.5 % of the requests, 4 % of the CPU time (about 10 minutes
of 4 hours) and 3 % of the database size. Only the candidates' photos can matter: at 3 MB each they use 36 % of Supabase's
cached egress, at 300 kB 4 %. The rest of Supabase's egress was not measured, since only its dashboard shows it.

CPU per call, from Vercel: password check 115 ms, refused sign-in 31 ms, vote 12 ms, status poll of a phone 15 ms.

## Sign-in limits

| Limits per minute: one address / everyone | 200 sign in at the opening | 200 activate and sign in at the opening |
|---|---|---|
| 20 / 30 (default) | 17 to 20 min, 50 to 100 locked out for a while | 34 min, 125 locked out |
| 40 / 50 | 5 min | longer |
| 70 / 80 | under 5 min | 5 min |

The sign-in times are calculated by the rules of `src/server/auth/throttle.ts`; for the default, the load above agrees.

## Not covered

Real phones and cameras, printing of cards, the public address (step 35), and signature sheets by faculty: a new database
has no faculties, and no screen adds them. Sheets by station work.
