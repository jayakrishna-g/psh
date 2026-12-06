#!/usr/bin/env bash
# Run the local runtime and the Electron desktop app in dev mode.
#
# Hosted services (API gateway, registry, Supabase, web client) are not part of
# this repository. Run them elsewhere, or point at hosted ones, and set their
# URLs in .env.local (git-ignored) or the environment. See
# docs/flows/local-development.md.

set -euo pipefail

cd "$(dirname "$0")/.."

LOG_DIR="${LOG_DIR:-logs/dev-desktop}"
PID_FILE="${PID_FILE:-.dev-desktop-pids}"
START_SERVICES="${START_SERVICES:-0}"
SYNC_DEPS="${SYNC_DEPS:-1}"
HEALTH_WAIT_SECONDS="${HEALTH_WAIT_SECONDS:-30}"
FORCE_PORTS="${FORCE_PORTS:-1}"

DESKTOP_RUNTIME_PORT="${DESKTOP_RUNTIME_PORT:-54321}"
API_GATEWAY_PORT="${API_GATEWAY_PORT:-8000}"
REGISTRY_PORT="${REGISTRY_PORT:-8001}"
WEB_CLIENT_PORT="${WEB_CLIENT_PORT:-3000}"

usage() {
  cat <<EOF
Usage: ./scripts/dev-desktop.sh [start|supervise|stop|status|logs]

Environment toggles:
  START_SERVICES=1          Unsupported here: hosted services run outside this repo.
  SYNC_DEPS=0               Skip pnpm install.
  DESKTOP_RUNTIME_PORT=54321 Override attached runtime port.

URLs:
  Runtime:    http://127.0.0.1:$DESKTOP_RUNTIME_PORT
  Web client: http://127.0.0.1:$WEB_CLIENT_PORT
EOF
}

require_command() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Missing required command: $1" >&2
    exit 1
  fi
}

load_env() {
  local caller_runtime_api_gateway_url="${RUNTIME_API_GATEWAY_URL:-}"
  local caller_runtime_registry_url="${RUNTIME_REGISTRY_URL:-}"
  local caller_runtime_supabase_url="${RUNTIME_SUPABASE_URL:-}"
  local caller_runtime_supabase_anon_key="${RUNTIME_SUPABASE_ANON_KEY:-}"
  local caller_web_client_url="${WEB_CLIENT_URL:-}"
  local caller_cairnly_runtime_url="${CAIRNLY_RUNTIME_URL:-}"

  if [ "${LOAD_INFRA_ENV:-1}" != "0" ] && [ -f infra.env ]; then
    set -a
    # shellcheck disable=SC1091
    source infra.env
    set +a
  fi
  # .env.local (git-ignored) carries the developer's own Supabase Cloud URL and
  # anon key, and any other hosted-service URLs; it wins over infra.env.
  if [ "${LOAD_INFRA_ENV:-1}" != "0" ] && [ -f .env.local ]; then
    set -a
    # shellcheck disable=SC1091
    source .env.local
    set +a
  fi

  # Cairnly Cloud is optional. Point the app at hosted services only when the
  # caller, .env.local or infra.env names them; otherwise it runs fully local.
  export_if_set RUNTIME_API_GATEWAY_URL "${caller_runtime_api_gateway_url:-${RUNTIME_API_GATEWAY_URL:-}}"
  export_if_set RUNTIME_REGISTRY_URL "${caller_runtime_registry_url:-${RUNTIME_REGISTRY_URL:-}}"
  export_if_set RUNTIME_SUPABASE_URL "${caller_runtime_supabase_url:-${RUNTIME_SUPABASE_URL:-${SUPABASE_URL:-}}}"
  export_if_set RUNTIME_SUPABASE_ANON_KEY "${caller_runtime_supabase_anon_key:-${RUNTIME_SUPABASE_ANON_KEY:-${SUPABASE_ANON_KEY:-}}}"
  export_if_set WEB_CLIENT_URL "${caller_web_client_url:-${WEB_CLIENT_URL:-}}"
  export CAIRNLY_RUNTIME_URL="${caller_cairnly_runtime_url:-http://127.0.0.1:$DESKTOP_RUNTIME_PORT}"
}

export_if_set() {
  # Empty means "not configured"; the runtime and desktop treat it as unset.
  export "$1=$2"
}

ensure_commands() {
  require_command pnpm
  require_command curl
  require_command lsof
  if [ "$DESKTOP_RUNTIME_PORT" != "54321" ]; then
    require_command uv
  fi
}

sync_deps() {
  if [ "$SYNC_DEPS" = "0" ]; then
    echo "Skipping desktop dependency sync (SYNC_DEPS=0)."
    return
  fi

  echo "Syncing workspace dependencies..."
  pnpm install >/dev/null
}

start_core_services() {
  if [ "$START_SERVICES" = "0" ]; then
    echo "Skipping core services startup (START_SERVICES=0); hosted services run outside this repo."
    return
  fi

  echo "START_SERVICES=1 is not supported: this repo has no hosted services." >&2
  echo "Start them from the services repository, or point .env.local at hosted ones." >&2
  exit 1
}

stop_pid_file() {
  if [ ! -f "$PID_FILE" ]; then
    return
  fi

  while IFS=: read -r pid name; do
    if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      echo "Stopped $name (PID $pid)"
    fi
  done < "$PID_FILE"
  rm -f "$PID_FILE"
}

free_runtime_port() {
  if [ "$FORCE_PORTS" = "0" ]; then
    return
  fi

  pids="$(lsof -ti tcp:"$DESKTOP_RUNTIME_PORT" -sTCP:LISTEN 2>/dev/null || true)"
  if [ -n "$pids" ]; then
    echo "Freeing runtime port $DESKTOP_RUNTIME_PORT"
    echo "$pids" | xargs kill 2>/dev/null || true
  fi
}

start_service() {
  local name="$1"
  local dir="$2"
  shift 2
  local log_path="$PWD/$LOG_DIR/$name.log"
  local pid_path="$PWD/$LOG_DIR/$name.pid"

  mkdir -p "$LOG_DIR"
  echo "Starting $name..."
  (
    cd "$dir"
    nohup "$@" > "$log_path" 2>&1 < /dev/null &
    echo "$!" > "$pid_path"
  )
  echo "$(cat "$pid_path"):$name" >> "$PID_FILE"
}

wait_for_http() {
  local name="$1"
  local url="$2"
  local waited=0

  printf "Waiting for %s" "$name"
  while [ "$waited" -lt "$HEALTH_WAIT_SECONDS" ]; do
    if curl --connect-timeout 1 --max-time 2 -fsS "$url" >/dev/null 2>&1; then
      echo " ready"
      return 0
    fi
    printf "."
    sleep 1
    waited=$((waited + 1))
  done

  echo " not ready yet; check $LOG_DIR/$name.log"
  return 1
}

start_runtime() {
  if [ "$DESKTOP_RUNTIME_PORT" = "54321" ]; then
    start_service runtime . \
      env \
        RUNTIME_API_GATEWAY_URL="$RUNTIME_API_GATEWAY_URL" \
        RUNTIME_REGISTRY_URL="$RUNTIME_REGISTRY_URL" \
        RUNTIME_SUPABASE_URL="$RUNTIME_SUPABASE_URL" \
        RUNTIME_SUPABASE_ANON_KEY="$RUNTIME_SUPABASE_ANON_KEY" \
        CAIRNLY_MESH_SECRET="${CAIRNLY_MESH_SECRET:-}" \
        pnpm run dev:runtime:attached
    return
  fi

  start_service runtime apps/runtime \
    env \
      RUNTIME_API_GATEWAY_URL="$RUNTIME_API_GATEWAY_URL" \
      RUNTIME_REGISTRY_URL="$RUNTIME_REGISTRY_URL" \
      RUNTIME_SUPABASE_URL="$RUNTIME_SUPABASE_URL" \
      RUNTIME_SUPABASE_ANON_KEY="$RUNTIME_SUPABASE_ANON_KEY" \
      CAIRNLY_MESH_SECRET="${CAIRNLY_MESH_SECRET:-}" \
      CAIRNLY_VARIANT_FILE="$PWD/variant.dev.json" \
      uv run python -m local_runtime serve --reload --port "$DESKTOP_RUNTIME_PORT"
}

start_desktop() {
  if [ "$DESKTOP_RUNTIME_PORT" = "54321" ]; then
    start_service desktop . \
      env \
        RUNTIME_API_GATEWAY_URL="$RUNTIME_API_GATEWAY_URL" \
        RUNTIME_REGISTRY_URL="$RUNTIME_REGISTRY_URL" \
        RUNTIME_SUPABASE_URL="$RUNTIME_SUPABASE_URL" \
        RUNTIME_SUPABASE_ANON_KEY="$RUNTIME_SUPABASE_ANON_KEY" \
        WEB_CLIENT_URL="$WEB_CLIENT_URL" \
        CAIRNLY_MESH_SECRET="${CAIRNLY_MESH_SECRET:-}" \
        pnpm run dev:desktop:attached
    return
  fi

  start_service desktop . \
    env \
      RUNTIME_API_GATEWAY_URL="$RUNTIME_API_GATEWAY_URL" \
      RUNTIME_REGISTRY_URL="$RUNTIME_REGISTRY_URL" \
      RUNTIME_SUPABASE_URL="$RUNTIME_SUPABASE_URL" \
      RUNTIME_SUPABASE_ANON_KEY="$RUNTIME_SUPABASE_ANON_KEY" \
      WEB_CLIENT_URL="$WEB_CLIENT_URL" \
      CAIRNLY_RUNTIME_URL="$CAIRNLY_RUNTIME_URL" \
      CAIRNLY_MESH_SECRET="${CAIRNLY_MESH_SECRET:-}" \
      CAIRNLY_VARIANT_FILE="$PWD/variant.dev.json" \
      pnpm --filter cairnly-desktop-client run dev
}

start_stack() {
  ensure_commands
  load_env
  start_core_services
  stop_pid_file
  free_runtime_port
  sleep 1
  : > "$PID_FILE"
  sync_deps
  start_runtime
  wait_for_http runtime "$CAIRNLY_RUNTIME_URL/health" || true
  start_desktop

  echo
  echo "Desktop dev stack started."
  echo "Runtime: $CAIRNLY_RUNTIME_URL"
  echo "Logs:    ./scripts/dev-desktop.sh logs"
  echo "Status:  ./scripts/dev-desktop.sh status"
  echo "Stop:    ./scripts/dev-desktop.sh stop"
}

supervise_stack() {
  start_stack

  shutdown_supervisor() {
    trap - INT TERM EXIT
    stop_stack
    exit 0
  }
  trap shutdown_supervisor INT TERM EXIT

  echo "Supervising desktop dev stack. Press Ctrl-C to stop."
  while true; do
    sleep 3600 &
    wait "$!"
  done
}

stop_stack() {
  load_env
  stop_pid_file
  free_runtime_port
  echo "Desktop dev stack stopped."
}

service_port() {
  case "$1" in
    runtime) echo "$DESKTOP_RUNTIME_PORT" ;;
    desktop) echo "-" ;;
    *) echo "" ;;
  esac
}

status_stack() {
  load_env

  if [ ! -f "$PID_FILE" ]; then
    echo "No desktop dev services running (no $PID_FILE file)."
    return
  fi

  printf "%-12s %-8s %-8s %s\n" "SERVICE" "PID" "PORT" "STATUS"
  printf "%-12s %-8s %-8s %s\n" "-------" "---" "----" "------"
  while IFS=: read -r pid name; do
    port="$(service_port "$name")"
    if kill -0 "$pid" 2>/dev/null; then
      printf "%-12s %-8s %-8s %s\n" "$name" "$pid" "${port:-"-"}" "running"
    else
      printf "%-12s %-8s %-8s %s\n" "$name" "$pid" "${port:-"-"}" "stopped"
    fi
  done < "$PID_FILE"
}

tail_logs() {
  if ! compgen -G "$LOG_DIR/*.log" >/dev/null; then
    echo "No logs found in $LOG_DIR."
    return
  fi
  tail -f "$LOG_DIR"/*.log
}

case "${1:-start}" in
  start)
    start_stack
    ;;
  supervise)
    supervise_stack
    ;;
  stop)
    stop_stack
    ;;
  status)
    status_stack
    ;;
  logs)
    tail_logs
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    usage
    exit 1
    ;;
esac
