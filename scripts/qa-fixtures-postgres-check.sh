#!/usr/bin/env bash
# Runs the QA fixture cleanup service against a disposable local Postgres whose schema is
# built like production (doc/release/migration-rehearsal.md, 2b): main@5bc53a8 migrations
# 001-026 plus its entity sync, then this branch's migrations 027-036.
# Needs docker, git and installed node_modules. Never touches any other database: it starts
# its own container on 127.0.0.1 and removes it (and its volume) on exit.
set -euo pipefail

IMAGE="postgis/postgis:17-3.5"
BASELINE_COMMIT="5bc53a8"
PORT="${QA_FIXTURE_PG_PORT:-55439}"
NAME="qa-fixtures-pg-check-$$"
ROOT="$(git rev-parse --show-toplevel)"
WORK="$(mktemp -d)"
MAIN_TREE="$WORK/main-$BASELINE_COMMIT"

cleanup() {
  docker rm -f -v "$NAME" >/dev/null 2>&1 || true
  git -C "$ROOT" worktree remove --force "$MAIN_TREE" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

export QA_FIXTURE_PG_CHECK=1 PGHOST=127.0.0.1 PGPORT="$PORT" PGUSER=postgres PGPASSWORD=qa-fixture-check PGDATABASE=trucycle

echo "== starting $IMAGE as $NAME on 127.0.0.1:$PORT"
docker run -d --rm --name "$NAME" -e POSTGRES_PASSWORD="$PGPASSWORD" -e POSTGRES_DB="$PGDATABASE" \
  -p "127.0.0.1:$PORT:5432" "$IMAGE" >/dev/null
for _ in $(seq 1 90); do
  if docker exec "$NAME" pg_isready -h 127.0.0.1 -U postgres -d "$PGDATABASE" >/dev/null 2>&1; then break; fi
  sleep 1
done
# The image restarts once after initdb; wait for the final server.
sleep 3
docker exec "$NAME" pg_isready -h 127.0.0.1 -U postgres -d "$PGDATABASE" >/dev/null

echo "== baseline: main@$BASELINE_COMMIT migrations 001-026 + entity sync"
git -C "$ROOT" worktree add --quiet --detach "$MAIN_TREE" "$BASELINE_COMMIT"
ln -s "$ROOT/node_modules" "$MAIN_TREE/node_modules"
MAIN_TREE="$MAIN_TREE" npx ts-node --transpile-only "$ROOT/src/testing/qa-fixtures-pg/build-baseline.ts"

echo "== this branch: migrations 027-036"
(cd "$ROOT" && npx ts-node --transpile-only src/testing/qa-fixtures-pg/apply-head-migrations.ts)

echo "== QA fixture cleanup checks"
(cd "$ROOT" && npx ts-node --transpile-only src/testing/qa-fixtures-pg/check.ts)
