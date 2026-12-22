#!/usr/bin/env bash
# Golden recording against the UNMODIFIED Go API (parity oracle), fully local.
#
#   tests/contract/oracle/go-oracle.sh record   [out-dir]   # fresh DB + seed + Go + record
#   tests/contract/oracle/go-oracle.sh stop                 # stop Go, stub, container
#
# Never touches production: Postgres runs in a throwaway docker container, Storage is
# the in-memory stub, the JWT secret is a fixed local test value. The Go binary is
# built OUTSIDE the repo, and run from a scratch directory so godotenv's autoload
# cannot pick up pemira-api/.env.
#
# Env overrides: CONTRACT_WORK (scratch dir), CONTRACT_PG_PORT (55433),
# CONTRACT_STUB_PORT (55434), CONTRACT_GO_PORT (55435), CONTRACT_PG_CONTAINER,
# CONTRACT_GO_TZ (zone the Go process runs in, default UTC).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP="$(cd "$HERE/../../.." && pwd)"           # pemira-next
API_SRC="$(cd "$APP/../pemira-api" && pwd)"   # read-only oracle source
WORK="${CONTRACT_WORK:-${TMPDIR:-/tmp}/pemira-contract}"
PG_PORT="${CONTRACT_PG_PORT:-55433}"
STUB_PORT="${CONTRACT_STUB_PORT:-55434}"
GO_PORT="${CONTRACT_GO_PORT:-55435}"
CONTAINER="${CONTRACT_PG_CONTAINER:-pemira-next-pg-step3}"
export PGPASSWORD=localdev
DB_URL="postgres://postgres:localdev@127.0.0.1:${PG_PORT}/pemira?sslmode=disable"
# Local fixture secret (not a real secret): only signs tokens for throwaway DBs.
TEST_JWT_SECRET="contract-harness-local-jwt-secret-0123456789"

mkdir -p "$WORK"
psql_admin() { psql -h 127.0.0.1 -p "$PG_PORT" -U postgres -v ON_ERROR_STOP=1 -q "$@"; }

ensure_container() {
  if ! docker ps --format '{{.Names}}' | grep -qx "$CONTAINER"; then
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
    docker run -d --name "$CONTAINER" -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=localdev \
      -e POSTGRES_DB=postgres -p "127.0.0.1:${PG_PORT}:5432" postgres:16 >/dev/null
  fi
  for _ in $(seq 1 60); do pg_isready -h 127.0.0.1 -p "$PG_PORT" -U postgres -q && break; sleep 1; done
  sleep 1
  # Template database = roles + baseline schema, built once per baseline version.
  local sum; sum="$(cat "$APP/db/baseline/roles.sql" "$APP/db/baseline/schema.sql" | sha256sum | cut -c1-16)"
  if [ "$(psql_admin -d postgres -Atc "SELECT shobj_description(oid,'pg_database') FROM pg_database WHERE datname='pemira_tpl'")" != "$sum" ]; then
    psql_admin -d postgres -c "DROP DATABASE IF EXISTS pemira_tpl" -c "CREATE DATABASE pemira_tpl"
    psql_admin -d pemira_tpl -f "$APP/db/baseline/roles.sql" >/dev/null
    psql_admin -d pemira_tpl -f "$APP/db/baseline/schema.sql" >/dev/null
    psql_admin -d postgres -c "COMMENT ON DATABASE pemira_tpl IS '$sum'"
  fi
}

fresh_db() {
  psql_admin -d postgres -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='pemira'" >/dev/null
  psql_admin -d postgres -c "DROP DATABASE IF EXISTS pemira" -c "CREATE DATABASE pemira TEMPLATE pemira_tpl"
  (cd "$APP" && DATABASE_URL="$DB_URL" pnpm exec tsx tests/contract/seed/seed.ts)
}

build_go() {
  if [ ! -x "$WORK/pemira-api-bin" ] || [ -n "$(find "$API_SRC" -name '*.go' -newer "$WORK/pemira-api-bin" -print -quit)" ]; then
    mkdir -p "$WORK/gotmp"
    (cd "$API_SRC" && GOTMPDIR="$WORK/gotmp" GOFLAGS=-mod=readonly go build -o "$WORK/pemira-api-bin" ./cmd/api)
  fi
}

stop_procs() {
  for f in go.pid stub.pid; do
    [ -f "$WORK/$f" ] && kill "$(cat "$WORK/$f")" 2>/dev/null || true
    rm -f "$WORK/$f"
  done
}

start_procs() {
  stop_procs
  (cd "$APP" && nohup pnpm exec tsx tests/contract/support/storage-stub.ts "$STUB_PORT" </dev/null >"$WORK/stub.log" 2>&1 & echo $! >"$WORK/stub.pid")
  mkdir -p "$WORK/run"
  # cwd = scratch dir: godotenv/autoload looks for ./.env, which must not be pemira-api/.env.
  (cd "$WORK/run" && env -i PATH="$PATH" HOME="$WORK/run" TZ="${CONTRACT_GO_TZ:-UTC}" APP_ENV=test HTTP_PORT="$GO_PORT" \
      DATABASE_URL="$DB_URL" JWT_SECRET="$TEST_JWT_SECRET" \
      SUPABASE_URL="http://127.0.0.1:${STUB_PORT}" SUPABASE_SECRET_KEY=local-stub-key \
      SUPABASE_MEDIA_BUCKET=media SUPABASE_BRANDING_BUCKET=branding \
      CORS_ALLOWED_ORIGINS="http://127.0.0.1:3000" \
      nohup "$WORK/pemira-api-bin" </dev/null >"$WORK/go.log" 2>&1 & echo $! >"$WORK/go.pid")
  for _ in $(seq 1 60); do curl -sf "http://127.0.0.1:${GO_PORT}/health" >/dev/null && return 0; sleep 0.5; done
  echo "Go API did not start; see $WORK/go.log" >&2; tail -20 "$WORK/go.log" >&2; return 1
}

case "${1:-record}" in
  record)
    OUT="${2:-$APP/tests/contract/golden}"
    ensure_container; build_go; fresh_db; start_procs
    (cd "$APP" && CONTRACT_BASE_URL="http://127.0.0.1:${GO_PORT}/api/v1" CONTRACT_STORAGE_ORIGIN="http://127.0.0.1:${STUB_PORT}" \
      DATABASE_URL="$DB_URL" CONTRACT_ORACLE=go pnpm exec tsx tests/contract/run.ts record "$OUT")
    stop_procs
    ;;
  start) ensure_container; build_go; fresh_db; start_procs; echo "Go API on http://127.0.0.1:${GO_PORT}/api/v1" ;;
  stop) stop_procs; docker rm -f "$CONTAINER" >/dev/null 2>&1 || true ;;
  *) echo "usage: $0 record [out-dir] | start | stop" >&2; exit 2 ;;
esac
