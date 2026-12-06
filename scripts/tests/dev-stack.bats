#!/usr/bin/env bats
# Unit tests for the desktop hot-reload dev script.

SCRIPTS_DIR="$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"

setup() {
  REPO_ROOT="$(mktemp -d)"
  export REPO_ROOT

  mkdir -p "$REPO_ROOT/scripts"
  mkdir -p "$REPO_ROOT/apps/runtime"

  cp "$SCRIPTS_DIR/dev-desktop.sh" "$REPO_ROOT/scripts/"

  MOCK_BIN="$REPO_ROOT/.mock-bin"
  mkdir -p "$MOCK_BIN"

  _write_mock() {
    printf '#!/usr/bin/env bash\n%s\n' "$2" > "$MOCK_BIN/$1"
    chmod +x "$MOCK_BIN/$1"
  }

  _write_mock curl 'exit 0'
  _write_mock lsof 'exit 1'
  _write_mock pnpm 'echo "$* SUPABASE=$RUNTIME_SUPABASE_URL" >> "$REPO_ROOT/pnpm.calls"; exit 0'
  _write_mock uv 'echo "$*" >> "$REPO_ROOT/uv.calls"; exit 0'
  _write_mock sleep 'exit 0'
  _write_mock tail 'exit 0'

  export PATH="$MOCK_BIN:$PATH"

  cat > "$REPO_ROOT/infra.env" <<EOT
API_GATEWAY_URL=http://127.0.0.1:8000
RUNTIME_API_GATEWAY_URL=http://127.0.0.1:8000
RUNTIME_REGISTRY_URL=http://127.0.0.1:8001
CAIRNLY_MESH_SECRET=test-secret
EOT
}

teardown() {
  if [ -f "$REPO_ROOT/.dev-desktop-pids" ]; then
    while IFS=: read -r pid _; do
      kill "$pid" 2>/dev/null || true
    done < "$REPO_ROOT/.dev-desktop-pids"
  fi
  rm -rf "$REPO_ROOT"
}

run_script() {
  run bash "$REPO_ROOT/scripts/$1" "${@:2}"
}

# start_service backgrounds each command; wait until its call is recorded.
wait_for_calls() {
  local file="$1" pattern="$2" tries=0
  while [ "$tries" -lt 50 ]; do
    if [ -f "$file" ] && grep -q -- "$pattern" "$file"; then return 0; fi
    command sleep 0.1
    tries=$((tries + 1))
  done
  return 1
}

@test "dev-desktop start launches runtime and desktop without hosted services by default" {
  SYNC_DEPS=0 run_script dev-desktop.sh start

  [ "$status" -eq 0 ]
  [[ "$output" == *"Skipping core services startup"* ]]
  [[ "$output" == *"Starting runtime"* ]]
  [[ "$output" == *"Starting desktop"* ]]
  [[ "$output" == *"Runtime: http://127.0.0.1:54321"* ]]
  wait_for_calls "$REPO_ROOT/pnpm.calls" "run dev:runtime:attached"
  wait_for_calls "$REPO_ROOT/pnpm.calls" "run dev:desktop:attached"
}

@test "dev-desktop refuses to start hosted services it does not own" {
  START_SERVICES=1 SYNC_DEPS=0 run_script dev-desktop.sh start

  [ "$status" -eq 1 ]
  [[ "$output" == *"START_SERVICES=1 is not supported"* ]]
  [ ! -f "$REPO_ROOT/pnpm.calls" ]
}

@test "dev-desktop reads the Supabase URL from .env.local" {
  echo "RUNTIME_SUPABASE_URL=https://project.supabase.co" > "$REPO_ROOT/.env.local"

  SYNC_DEPS=0 run_script dev-desktop.sh start

  [ "$status" -eq 0 ]
  wait_for_calls "$REPO_ROOT/pnpm.calls" "run dev:runtime:attached SUPABASE=https://project.supabase.co"
}

@test "dev-desktop supports custom attached runtime port" {
  DESKTOP_RUNTIME_PORT=55432 SYNC_DEPS=0 run_script dev-desktop.sh start

  [ "$status" -eq 0 ]
  [[ "$output" == *"Runtime: http://127.0.0.1:55432"* ]]
  wait_for_calls "$REPO_ROOT/uv.calls" "local_runtime serve --reload --port 55432"
  wait_for_calls "$REPO_ROOT/pnpm.calls" "--filter cairnly-desktop-client run dev"
}
