# Password hashing and sign-in throttling (plan step 14)

Code: `src/server/auth/password.ts`, `src/server/auth/throttle.ts`, `src/server/auth/token.ts`,
`src/server/auth/require-auth.ts`. Configuration: `src/env/schema.ts`, `.env.example`.
Measured 2026-12-21.

## The rule

Plan, "Password hashing": the strongest setting from OWASP's list for which hashing one activation and three
sign-ins per voter, for the assumed electorate, uses no more than a quarter of Hobby's monthly active CPU.

- Assumed electorate: 10,000 voters (the figure the plan uses for exports, issuance and quotas).
- Hashes: 10,000 x 4 = 40,000 a month.
- Hobby active CPU: 4 h = 14,400 s a month; a quarter is 3,600 s.
- So one hash may cost at most 3,600 s / 40,000 = **90 ms of CPU**.

## Measurement

Command (`scripts/auth/measure-scrypt.mjs`; median of 8 runs after a warm-up, CPU time from
`process.cpuUsage()`, which includes the thread-pool thread that runs scrypt):

```
docker run --rm --cpus=1 --memory=2g \
  -v "$(dirname "$(readlink -f "$(which node)")")":/nodebin:ro -v "$PWD":/app:ro -w /app \
  postgres:17 /nodebin/node scripts/auth/measure-scrypt.mjs
```

The host's Node 24.18.0 is mounted into a local glibc image (no `node:24` image was pulled; the plan forbids
remote connections in this step). Inside, `os.availableParallelism()` is 1. Host CPU: AMD Ryzen 7 3700U.

| Setting | On OWASP's list | Memory | CPU per hash | 40,000 hashes | Share of 14,400 s | Fits (<= 25 %) |
|---|---|---|---|---|---|---|
| N=2^17, r=8, p=1 | yes | 128 MiB | 294.4 ms | 11,776 s | 81.8 % | no |
| N=2^16, r=8, p=2 | yes | 64 MiB | 275.7 ms | 11,028 s | 76.6 % | no |
| N=2^15, r=8, p=3 | yes | 32 MiB | 201.5 ms | 8,060 s | 56.0 % | no |
| N=2^14, r=8, p=5 | yes | 16 MiB | 162.8 ms | 6,512 s | 45.2 % | no |
| N=2^13, r=8, p=10 | yes | 8 MiB | 158.1 ms | 6,324 s | 43.9 % | no |
| N=2^16, r=8, p=1 | no | 64 MiB | 147.8 ms | 5,912 s | 41.0 % | no |
| **N=2^15, r=8, p=1** | no | **32 MiB** | **74.1 ms** | **2,964 s** | **20.6 %** | **yes** |
| N=2^14, r=8, p=1 | no | 16 MiB | 36.5 ms | 1,460 s | 10.1 % | yes |

Wall time per hash equals CPU time within 1 ms on one CPU.

## Decision: N=2^15, r=8, p=1 (a deviation from the rule's wording)

**No setting on OWASP's list fits the rule** on this machine: the cheapest one (N=2^13, p=10) would use 44 % of
the month's CPU, almost twice the quarter. The rule has no answer, so a fallback was applied, chosen to keep the
budget constraint, which protects against the site being paused:

> If no OWASP setting fits, take OWASP's r=8, p=1 family (the list's first and most memory-hard entry) and
> the largest N whose projected hashing fits the quarter.

That gives **N=2^15, r=8, p=1**: 32 MiB per hash, which is more memory per guess than OWASP's N=2^14/p=5
and N=2^13/p=10 settings, at about a quarter of the CPU time of OWASP's N=2^15/p=3. Projected hashing: 2,964 s,
**20.6 % of Hobby's monthly active CPU**.

Open question for the user (recorded in the step report): accept the fallback, or use OWASP's N=2^13, r=8,
p=10 and accept about 44 % of the monthly CPU for hashing alone. The measuring CPU is a 2019 laptop part;
Vercel's is likely faster, so step 36 measures on the deployment and may move to a stronger setting. The
parameters are stored in each hash, so a change needs no migration: `verifyPassword` reports `needsRehash` and
sign-in (step 15) rehashes after a successful verification.

`maxmem`: set to twice the memory scrypt needs (`maxmemFor`, 64 MiB here). Node's default (32 MiB) refuses
N=2^15, r=8 ("memory limit exceeded"); a unit test shows the default refusing and the module succeeding.

## Concurrency and the thread pool

scrypt runs on libuv's thread pool, which also serves `fs`, `dns.lookup` and zlib. The password module lets at
most `PASSWORD_HASH_CONCURRENCY` (default 2) derivations run at once per process and queues the rest in order;
the start-up check requires it to be lower than `UV_THREADPOOL_SIZE`.

- **`UV_THREADPOOL_SIZE=6`** is set in the process environment: in Vercel (Production and Preview) as an
  environment variable, by `pnpm dev` for `next dev` (`scripts/dev.mjs`), and in `.env.example`. Node reads it
  when the thread pool starts, so a value only in `.env.local` comes too late; `pnpm dev` passes it on.
  Whether Vercel's runtime applies it before the pool starts is checked in the first deployment (step 18: `threadPool.threads` of `POST /api/preview/checks`, `docs/vercel-setup.md`).

Acceptance check, twenty concurrent verifications and an unrelated request (`scripts/auth/bench-concurrent-verify.mts`):
the server process uses the real password module; a child process in the same container keeps twenty
verifications in flight and requests `/unrelated` (a thread-pool file read and a JSON answer) every 20 ms, 300
samples.

```
docker run --rm --cpus=1 --memory=2g -e UV_THREADPOOL_SIZE=6 \
  -v "$(dirname "$(readlink -f "$(which node)")")":/nodebin:ro -v "$PWD":/app:ro -w /app \
  postgres:17 /nodebin/node --conditions=react-server --import tsx scripts/auth/bench-concurrent-verify.mts
```

| Container | Thread pool / hashes at once | Unrelated idle p95 | Unrelated under load p50 / p95 / max | Verifications/s | < 200 ms |
|---|---|---|---|---|---|
| `--cpus=1` | 6 / 2 (shipped) | 1.9 ms | 1.6 / **58.8** / 62.1 ms | 11.7 | **pass** |
| `--cpus=1` | 4 (unset) / 2 | 2.4 ms | 2.0 / 58.5 / 65.5 ms | 10.5 | pass |
| `--cpus=1 --cpuset-cpus=0` | 6 / 2 | 3.4 ms | 1.6 / 13.9 / 50.9 ms | 13.8 | pass |
| `--cpus=1` | 24 / 20 (no limit, for comparison) | 1.7 ms | 204.8 / 497.7 / 888.8 ms | 6.9 | fail |

The p95 of about 59 ms with `--cpus=1` comes from the CFS quota: the hashing threads spend the 100 ms quota on
several host cores and the whole container then waits. Without the concurrency limit the same load gives
498 ms, which is why the limit exists. Hashing never failed on the 2 GB memory limit.

## Throttle configuration (defaults)

| Key | Variable | Default | Refusal |
|---|---|---|---|
| (identifier, IP), strict | `AUTH_PAIR_LIMIT` / `AUTH_PAIR_WINDOW_SECONDS` | 5 per 900 s | 429 `RATE_LIMIT_EXCEEDED` |
| identifier, loose | `AUTH_IDENTIFIER_LIMIT` / `AUTH_IDENTIFIER_WINDOW_SECONDS` | 30 per 86,400 s | 429 `IDENTIFIER_LOCKED`; cleared early only by `adminUnlock` |
| IP, generous | `AUTH_IP_LIMIT_PER_MINUTE` | 20 per minute | 429 `RATE_LIMIT_EXCEEDED` |
| global hashing cap | `AUTH_HASH_CAP_PER_MINUTE` | 30 per minute | 503 `AUTH_BUSY` |

Every refusal carries `Retry-After` (seconds to the end of the refusing window). Windows are fixed
(`window_start` = the time rounded down to the window). Start-up is refused when the per-IP limit is not lower
than the cap, or the pair limit not lower than the identifier limit (`src/env/schema.ts`, checked by
`src/instrumentation.ts`).

Sizing of the cap: 30 hashes a minute x 74.1 ms = 2.2 s of CPU a minute. Hashing at the cap for a whole day
costs 3,200 s, 22 % of the month's CPU. The cap bounds what an attack can spend per day; it does not stop an
attack that runs at the cap for more than about four days, which the Vercel Firewall rule on the auth paths
(plan) and the monitoring in the runbook (step 36) must catch. For legitimate use 30 a minute is 1,800 sign-ins
an hour; an opening rush beyond that gets 503 with `Retry-After` and the client retries.

The per-IP limit (20 a minute) is below the cap, so one address cannot take the whole cap; on a campus behind
one address, 20 sign-in attempts a minute is the ceiling for that address.

Counters are incremented before anything is verified, in the order pair, identifier, IP, stopping at the first
refusal; the hashing cap is taken only for an account that has a password, after all three. A request for an
unknown identifier or an account without a password is answered after the counters without any hash, so its
timing can show whether an identifier is on the roll (accepted in the plan). `pruneThrottle` removes ended
windows (for the daily cron, step 23).
