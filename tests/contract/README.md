# Golden contract harness (plan step 3)

Records the `/api/v1` contract of the unmodified Go API (the parity oracle) as normalized golden files, and
compares any later implementation (Next.js Route Handlers) against them. Local only: throwaway Postgres in docker,
in-memory Storage stub, fixed local JWT secret. Never point it at Supabase or production.

| Piece | File |
|---|---|
| Scenario (ordered steps, covers every "used" route of `docs/parity/endpoint-matrix.md`) | `scenario/steps.ts` |
| Seed: one fixture election per phase, dates relative to the seeding moment | `seed/fixtures.ts`, `seed/seed.ts` (oracle schema, frozen) |
| Target seed: the same entities and ids on the target schema, scrypt accounts, activated (plan step 13) | `seed/target.ts` (`pnpm db:seed`) |
| Check that every seeded id the goldens reference exists in a seeded target database | `seed/golden-ids.ts` (`pnpm test:contract:seed-ids`) |
| Per-candidate detector of the route sweep, validated on the goldens | `lib/per-candidate.ts`, `per-candidate.test.ts` |
| Runner + normalizer (ids/timestamps/tokens masked) | `lib/runner.ts`, `lib/normalize.ts` |
| Auth transport, pluggable (Bearer for the Go oracle, cookies for Next.js) | `lib/transport.ts` (`CONTRACT_AUTH_TRANSPORT=bearer\|cookie`) |
| Comparer + deviation register reader | `lib/compare.ts`, `lib/deviations.ts`, `docs/parity/deviations.md` |
| Table snapshot of all write-target tables (compared on the columns common to both schemas) | `lib/snapshot.ts`, `oneSidedColumns` in `lib/compare.ts` |
| Storage stub | `support/storage-stub.ts` |
| Go oracle driver | `oracle/go-oracle.sh` |
| Committed goldens (CI needs no Go) | `golden/` |
| Per-step golden comparison of ported endpoints without a server: the runner's `fetch` option dispatches to the Route Handlers in-process (`tests/integration/support/dispatch.ts`); snapshots through a driver with `snapshotTablesAsync` (a synchronous psql child would deadlock an in-process PGlite). Step 20: `tests/integration/contract/public-reads-golden.test.ts` | integration suite |
| Full golden comparison (step 34): the whole scenario in order on one database, tables included, under the complete register | `tests/integration/contract/full-golden.test.ts` (integration suite) |
| Every Go route has a handler or a row in `docs/parity/not-ported.md` | `not-ported.test.ts` |

## Commands

```sh
# Record goldens from Go: fresh container DB (port 55433) + baseline + seed, Go built outside the repo
tests/contract/oracle/go-oracle.sh record                 # -> tests/contract/golden/
tests/contract/oracle/go-oracle.sh record /tmp/run2       # second run, for the determinism check
diff -r tests/contract/golden /tmp/run2                   # must be empty
tests/contract/oracle/go-oracle.sh stop

# Record a candidate (e.g. Next.js on :3000, same seed procedure, same storage stub)
CONTRACT_BASE_URL=http://127.0.0.1:3000/api/v1 CONTRACT_STORAGE_ORIGIN=http://127.0.0.1:55434 \
  DATABASE_URL=postgres://postgres:localdev@127.0.0.1:55433/pemira pnpm exec tsx tests/contract/run.ts record /tmp/next

# Compare (exit 1 on any difference outside the deviation register; --step N = rows with From step <= N)
pnpm exec tsx tests/contract/run.ts compare tests/contract/golden /tmp/next --step 14

# Table snapshot only
DATABASE_URL=... pnpm exec tsx tests/contract/run.ts snapshot out.json

# Unit tests (normalizer, comparer, deviation skipping, coverage, seed clock, golden integrity)
pnpm test:contract
```

## Rules

- **Clock**: every seeded date is relative to the seeding moment; each fixture election sits in the middle of its
  phase, 5 days from every boundary, with a matching `status`, so Go's lazy status transitions never fire and no fake
  clock is needed. Boundary instants are unit-tested in Next.js through the injectable `now()` (step 14).
- **Broken in Go**: a 5xx from Go is never written as golden; it goes to `golden/broken-in-go.json` and needs a
  `BIW-*` decision in the deviation register and an entry in section 9 of the matrix (`golden.test.ts` enforces it).
- **Masking**: see the header of `lib/normalize.ts`. Generated ids (>= 1000, the seed moves every sequence to 1000)
  and UUIDs are renumbered by first appearance, so references stay comparable; seeded ids are kept verbatim.
- **Deviations**: the comparer skips exactly the register rows and reports rows that matched nothing.
- Data: synthetic only (fake NIM ranges, `example.test` emails, fixture password `local-dev-only`).
