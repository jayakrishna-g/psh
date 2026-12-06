#!/usr/bin/env bash
# Desktop dev stack launcher: Electron client + local Python runtime, against the
# hosted backend services, in a per-worktree unique variant identity.
#
# Subcommands: up | status | logs | stop | doctor
# See ../SKILL.md for the overview and ../REFERENCE.md for the failure modes.
#
# Portable to macOS stock bash 3.2: no `setsid`, no `mapfile`, no `${arr[@]}`
# expansion of possibly-empty arrays under `set -u`.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
DESKTOP_STACK="$REPO_ROOT"
RUNTIME_DIR="$DESKTOP_STACK/apps/runtime"
GEN_DIR="$DESKTOP_STACK/.generated"
INFRA_ENV="$REPO_ROOT/infra.env"
TEMPLATE_VARIANT="$DESKTOP_STACK/variant.dev.json"

# ---------------------------------------------------------------------------
# Identity
# ---------------------------------------------------------------------------

hash_suffix() {
  local input="$1"
  if command -v shasum >/dev/null 2>&1; then
    printf '%s' "$input" | shasum -a 256 | cut -c1-6
  elif command -v sha256sum >/dev/null 2>&1; then
    printf '%s' "$input" | sha256sum | cut -c1-6
  else
    printf '%s' "$input" | cksum | tr -d ' ' | cut -c1-6
  fi
}

resolve_suffix() {
  if [ -n "${CAIRNLY_DEV_SUFFIX:-}" ]; then
    printf '%s' "$CAIRNLY_DEV_SUFFIX"
    return
  fi
  # Reuse an already-generated variant so restarts keep the same data dir and
  # therefore the same login state.
  local existing base
  existing="$(ls -1t "$GEN_DIR"/variant.dev-*.json 2>/dev/null | head -1 || true)"
  if [ -n "$existing" ]; then
    base="${existing##*/}"
    base="${base%.json}"
    printf '%s' "${base#variant.dev-}"
    return
  fi
  hash_suffix "$REPO_ROOT"
}

SUFFIX="$(resolve_suffix)"
VARIANT_FILE="$GEN_DIR/variant.dev-$SUFFIX.json"
STATE_DIR="$GEN_DIR/dev-stack/$SUFFIX"
RUNTIME_PID_FILE="$STATE_DIR/runtime.pid"
DESKTOP_PID_FILE="$STATE_DIR/desktop.pid"
PORT_FILE="$STATE_DIR/port"
RUNTIME_LOG="$STATE_DIR/runtime.log"
DESKTOP_LOG="$STATE_DIR/desktop.log"

# Everything the stack owns lives under DEV_HOME — inside the repo, inside the
# already-git-ignored .generated tree. Deleting the worktree then cleans up
# completely, and no per-checkout state accumulates in $HOME.
#
# CAIRNLY_HOME is the single knob: the Python runtime (_cairnly_home in
# runtime/local_runtime/settings.py) and the TS bindings (cairnlyHomeRoot in
# runtime-bindings/src/node-runtime/runtime-bootstrap.ts) both honour it, and
# the data dir, runtime install root and log root all derive from it. Setting
# CAIRNLY_DATA_DIR instead would move only the data dir and leave logs/runtime
# behind in $HOME.
#
# Attached mode keeps this small (~300KB: sqlite DBs, auth-store, logs, locks).
# MANAGED mode would download a ~440MB python/uv/node prereq toolchain into it —
# which is why this skill always attaches.
DEV_HOME="${CAIRNLY_DEV_HOME:-$GEN_DIR/dev-home/$SUFFIX}"
DATA_DIR="$DEV_HOME"
# Where an earlier version of this skill put everything, before relocation.
LEGACY_HOME="$HOME/.cairnly-dev-$SUFFIX"
RECLAIMED=0

# Electron's own userData is join(app.getPath('appData'), appName) with no env
# override (desktop/src/main/app/identity.ts), so it cannot be relocated into
# the repo — only cleaned up. macOS appData location.
variant_app_name() {
  [ -f "$VARIANT_FILE" ] || return 0
  python3 -c 'import json, sys
try:
    print(json.load(open(sys.argv[1])).get("appName", ""))
except Exception:
    pass' "$VARIANT_FILE" 2>/dev/null || true
}

electron_user_data_dir() {
  local name
  name="$(variant_app_name)"
  [ -n "$name" ] || return 0
  printf '%s' "$HOME/Library/Application Support/$name"
}

# ---------------------------------------------------------------------------
# Hosted service URLs (read from the tracked infra.env; never duplicated here)
# ---------------------------------------------------------------------------

# Non-fatal lookup: prints the value, or nothing when absent.
infra_get() {
  local key="$1"
  [ -f "$INFRA_ENV" ] || return 0
  grep -E "^${key}=" "$INFRA_ENV" | tail -1 | cut -d= -f2- | tr -d '\r' || true
}

# Fatal wrapper used by up/status: the hosted URLs are the whole point.
require_infra() {
  local key="$1" value
  value="${!key:-}"
  if [ -n "$value" ]; then printf '%s' "$value"; return 0; fi
  value="$(infra_get "$key")"
  if [ -z "$value" ]; then
    echo "ERROR: $key is not set in $INFRA_ENV." >&2
    echo "       This skill targets the hosted backend services and reads their" >&2
    echo "       URLs from infra.env rather than hardcoding them." >&2
    exit 1
  fi
  printf '%s' "$value"
}

load_hosted_urls() {
  GATEWAY_URL="$(require_infra RUNTIME_API_GATEWAY_URL)"
  REGISTRY_URL="$(require_infra RUNTIME_REGISTRY_URL)"
  SUPABASE_URL_VALUE="$(require_infra RUNTIME_SUPABASE_URL)"
  SUPABASE_ANON_KEY_VALUE="$(require_infra RUNTIME_SUPABASE_ANON_KEY)"
  WEB_URL="$(require_infra WEB_CLIENT_URL)"
  MESH_SECRET="$(require_infra CAIRNLY_MESH_SECRET)"
}

# ---------------------------------------------------------------------------
# Environment isolation
#
# A worktree shell launched from a live Cairnly desktop app inherits CAIRNLY_* / PYAPP
# variables pinned to that install. They outrank the variant manifest, so the
# dev runtime would attach to (and contend with) the live install's data dir.
#
# So: unset the whole family, then pin CAIRNLY_HOME to the repo-local DEV_HOME.
# The derived vars (CAIRNLY_DATA_DIR, CAIRNLY_RUNTIME_HOME, CAIRNLY_LOG_DIR) stay unset on
# purpose — both stacks compute them from CAIRNLY_HOME, which keeps the Python and
# Electron views of the layout in agreement. `env` applies NAME=VALUE after -u,
# so the pin always wins over an inherited value.
# ---------------------------------------------------------------------------

iso_env() {
  env \
    -u CAIRNLY_HOME \
    -u CAIRNLY_DATA_DIR \
    -u CAIRNLY_RUNTIME_HOME \
    -u CAIRNLY_LOG_DIR \
    -u CAIRNLY_RUNTIME_INSTANCE_DIR \
    -u CAIRNLY_RUNTIME_LOG_DIR \
    -u CAIRNLY_RUNTIME_LOG_ID \
    -u CAIRNLY_RUNTIME_REGISTRY_RECORD \
    -u CAIRNLY_RUNTIME_URL \
    -u PYAPP \
    -u UV_CACHE_DIR \
    -u "PYAPP_INSTALL_DIR_CAIRNLY-LOCAL-RUNTIME" \
    CAIRNLY_HOME="$DEV_HOME" \
    "$@"
}

# Space-separated list of leaked ambient vars (empty string when clean).
leaked_vars() {
  local v out=""
  for v in CAIRNLY_HOME CAIRNLY_DATA_DIR CAIRNLY_RUNTIME_HOME CAIRNLY_LOG_DIR \
           CAIRNLY_RUNTIME_INSTANCE_DIR CAIRNLY_RUNTIME_LOG_DIR CAIRNLY_RUNTIME_LOG_ID \
           CAIRNLY_RUNTIME_REGISTRY_RECORD PYAPP; do
    if [ -n "${!v:-}" ]; then out="$out$v "; fi
  done
  printf '%s' "$out"
}

# ---------------------------------------------------------------------------
# Variant manifest
# ---------------------------------------------------------------------------

write_variant() {
  if [ ! -f "$TEMPLATE_VARIANT" ]; then
    echo "ERROR: template variant not found at $TEMPLATE_VARIANT" >&2
    exit 1
  fi
  mkdir -p "$GEN_DIR"
  if [ -f "$VARIANT_FILE" ]; then return 0; fi
  CAIRNLY_DEV_SUFFIX_OUT="$SUFFIX" CAIRNLY_DEV_TEMPLATE="$TEMPLATE_VARIANT" \
  CAIRNLY_DEV_DEST="$VARIANT_FILE" python3 - <<'PY'
import json, os

suffix = os.environ["CAIRNLY_DEV_SUFFIX_OUT"]
with open(os.environ["CAIRNLY_DEV_TEMPLATE"], encoding="utf-8") as fh:
    v = json.load(fh)

v["appName"] = "{} {}".format(v["appName"], suffix)
v["appId"] = "{}.{}".format(v["appId"], suffix)
v["dataDir"] = "{}-{}".format(v["dataDir"], suffix)
v["runtimeCommand"] = "{}-{}".format(v["runtimeCommand"], suffix)
v["cliCommand"] = "{}-{}".format(v["cliCommand"], suffix)

with open(os.environ["CAIRNLY_DEV_DEST"], "w", encoding="utf-8") as fh:
    json.dump(v, fh, indent=2)
    fh.write("\n")
PY
  echo "Generated variant manifest: $VARIANT_FILE"
}

# ---------------------------------------------------------------------------
# ws optional-peer shims
#
# `ws` requires bufferutil / utf-8-validate inside try/catch and falls back to
# pure JS. They are optional peers absent from package-lock.json, so Vite emits
# a stub whose `throw` is concatenated at bundle top level and escapes the
# catch, crashing Electron during load. A resolvable pure-JS module removes the
# stub. `pnpm install` deletes these, so they are re-applied on every `up`.
# ---------------------------------------------------------------------------

write_ws_shims() {
  local nm="$DESKTOP_STACK/node_modules"
  if [ ! -d "$nm/ws" ]; then
    echo "NOTE: node_modules/ws absent — run: ppnpm install" >&2
    return 0
  fi

  if [ ! -f "$nm/bufferutil/index.js" ]; then
    mkdir -p "$nm/bufferutil"
    cat > "$nm/bufferutil/package.json" <<'JSON'
{
  "name": "bufferutil",
  "version": "4.0.0-devshim",
  "description": "Dev shim: pure-JS stand-in for the optional native bufferutil peer of ws.",
  "main": "index.js",
  "private": true
}
JSON
    cat > "$nm/bufferutil/index.js" <<'JS'
'use strict';

// Dev shim for the optional native `bufferutil` peer of `ws`.
// Semantics are identical to ws's own JS fallbacks (_mask/_unmask in
// ws/lib/buffer-util.js). See .cairnly/skills/desktop-dev-stack/REFERENCE.md.

function mask(source, maskBuf, output, offset, length) {
  for (let i = 0; i < length; i++) {
    output[offset + i] = source[i] ^ maskBuf[i & 3];
  }
}

function unmask(buffer, maskBuf) {
  for (let i = 0; i < buffer.length; i++) {
    buffer[i] ^= maskBuf[i & 3];
  }
}

module.exports = { mask, unmask };
JS
    echo "Installed ws shim: bufferutil"
  fi

  if [ ! -f "$nm/utf-8-validate/index.js" ]; then
    mkdir -p "$nm/utf-8-validate"
    cat > "$nm/utf-8-validate/package.json" <<'JSON'
{
  "name": "utf-8-validate",
  "version": "5.0.0-devshim",
  "description": "Dev shim: pure-JS stand-in for the optional native utf-8-validate peer of ws.",
  "main": "index.js",
  "private": true
}
JSON
    cat > "$nm/utf-8-validate/index.js" <<'JS'
'use strict';

// Dev shim for the optional native `utf-8-validate` peer of `ws`.
// ws calls this module as a bare function: isValidUTF8(buf) -> boolean.

const { isUtf8 } = require('buffer');

function jsIsValidUTF8(buf) {
  const len = buf.length;
  let i = 0;

  while (i < len) {
    if ((buf[i] & 0x80) === 0) {
      i++;
    } else if ((buf[i] & 0xe0) === 0xc0) {
      if (i + 1 === len || (buf[i + 1] & 0xc0) !== 0x80 || (buf[i] & 0xfe) === 0xc0) {
        return false;
      }
      i += 2;
    } else if ((buf[i] & 0xf0) === 0xe0) {
      if (
        i + 2 >= len ||
        (buf[i + 1] & 0xc0) !== 0x80 ||
        (buf[i + 2] & 0xc0) !== 0x80 ||
        (buf[i] === 0xe0 && (buf[i + 1] & 0xe0) === 0x80) ||
        (buf[i] === 0xed && (buf[i + 1] & 0xe0) === 0xa0)
      ) {
        return false;
      }
      i += 3;
    } else if ((buf[i] & 0xf8) === 0xf0) {
      if (
        i + 3 >= len ||
        (buf[i + 1] & 0xc0) !== 0x80 ||
        (buf[i + 2] & 0xc0) !== 0x80 ||
        (buf[i + 3] & 0xc0) !== 0x80 ||
        (buf[i] === 0xf0 && (buf[i + 1] & 0xf0) === 0x80) ||
        (buf[i] === 0xf4 && buf[i + 1] > 0x8f) ||
        buf[i] > 0xf4
      ) {
        return false;
      }
      i += 4;
    } else {
      return false;
    }
  }

  return true;
}

module.exports = typeof isUtf8 === 'function' ? (buf) => isUtf8(buf) : jsIsValidUTF8;
JS
    echo "Installed ws shim: utf-8-validate"
  fi
}

# Confirms both shims resolve AND behave: mask/unmask must round-trip, and the
# UTF-8 validator must accept valid sequences and reject the classic invalids.
verify_ws_shims() {
  local nm="$DESKTOP_STACK/node_modules"
  [ -f "$nm/bufferutil/index.js" ] || return 1
  [ -f "$nm/utf-8-validate/index.js" ] || return 1
  ( cd "$nm" && node -e '
    const bu = require("bufferutil");
    const uv = require("utf-8-validate");
    const src = Buffer.from("round-trip check payload for the dev shim");
    const m = Buffer.from([0x12, 0x34, 0x56, 0x78]);
    const out = Buffer.alloc(src.length);
    bu.mask(src, m, out, 0, src.length);
    const masked = Buffer.from(out);
    bu.unmask(masked, m);
    if (!masked.equals(src)) throw new Error("mask/unmask round-trip failed");
    if (out.equals(src)) throw new Error("mask did not change bytes");
    if (!uv(Buffer.from("hello 你好"))) throw new Error("valid utf8 rejected");
    if (uv(Buffer.from([0xc3]))) throw new Error("truncated utf8 accepted");
    if (uv(Buffer.from([0xc0, 0x80]))) throw new Error("overlong utf8 accepted");
    if (uv(Buffer.from([0xed, 0xa0, 0x80]))) throw new Error("surrogate accepted");
  ' ) >/dev/null 2>&1
}

# ---------------------------------------------------------------------------
# Ports and processes
# ---------------------------------------------------------------------------

port_free() { ! lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }

pick_port() {
  local want="${DESKTOP_RUNTIME_PORT:-54321}" p
  if port_free "$want"; then printf '%s' "$want"; return; fi
  for p in $(seq "$want" $((want + 100))); do
    if port_free "$p"; then printf '%s' "$p"; return; fi
  done
  echo "ERROR: no free port in $want..$((want + 100))" >&2
  exit 1
}

current_port() {
  if [ -f "$PORT_FILE" ]; then cat "$PORT_FILE"; else printf '54321'; fi
}

pid_alive() { [ -n "${1:-}" ] && kill -0 "$1" 2>/dev/null; }

read_pid() { if [ -f "$1" ]; then cat "$1"; fi; }

# Recursively signal a process and its descendants. macOS has no `setsid`, so
# there is no private process group to signal; walk the tree instead. Children
# first, so npm/electron-vite cannot outlive Electron or vice versa.
kill_tree() {
  local pid="$1" sig="$2" child
  for child in $(pgrep -P "$pid" 2>/dev/null || true); do
    kill_tree "$child" "$sig"
  done
  kill -"$sig" "$pid" 2>/dev/null || true
}

stop_one() {
  local pid="$1" name="$2" i
  if ! pid_alive "$pid"; then
    if [ -n "$pid" ]; then echo "  $name: not running (stale pid $pid)"; fi
    return 0
  fi
  # A recorded pid can be REUSED by an unrelated process after a reboot or a
  # crash, so liveness alone is not ownership. That matters here because this
  # script promises to "stop only what it started" while other worktrees and the
  # live install run runtimes on the same machine — killing an unrelated process
  # is the exact failure the narrow teardown exists to avoid. Verify the process
  # belongs to this worktree (cwd under REPO_ROOT) before signalling it.
  local cwd
  cwd="$(proc_cwd "$pid")"
  if [ -n "$cwd" ] && [ "${cwd#"$REPO_ROOT"}" = "$cwd" ]; then
    echo "  $name: pid $pid is no longer this worktree's (cwd '$cwd'); not touching it" >&2
    return 0
  fi
  kill_tree "$pid" TERM
  for i in $(seq 1 15); do
    pid_alive "$pid" || break
    sleep 1
  done
  if pid_alive "$pid"; then
    kill_tree "$pid" KILL
    sleep 1
  fi
  if pid_alive "$pid"; then
    echo "  $name: FAILED to stop (pid $pid)" >&2
    return 1
  fi
  echo "  $name: stopped (pid $pid)"
}

# Working directory of a pid. This is the reliable discriminator between "ours"
# and "someone else's": processes in this worktree have a cwd under REPO_ROOT,
# while the live install and other checkouts do not. Command-line matching is
# not enough, because wrapper shells carry relative paths.
proc_cwd() {
  lsof -a -p "$1" -d cwd -Fn 2>/dev/null | grep '^n' | head -1 | cut -c2- || true
}

# Pid of a live runtime that owns THIS variant's data dir, per its lock file.
# The lock's db_path is authoritative identity, so this can never select the
# live install or another worktree's runtime. Checks the repo-local home and
# the pre-relocation $HOME location, so a runtime started by an older version
# of this skill (or by hand) is still reclaimed rather than double-started.
variant_runtime_pid() {
  local home lock pid
  for home in "$DATA_DIR" "$LEGACY_HOME"; do
    lock="$(ls -1 "$home"/runtime/instances/*/runtime.lock 2>/dev/null | head -1 || true)"
    [ -n "$lock" ] || continue
    pid="$(python3 -c 'import json, sys
lock, home = sys.argv[1], sys.argv[2]
try:
    d = json.load(open(lock))
except Exception:
    sys.exit(0)
db = d.get("db_path") or ""
pid = d.get("pid")
if pid and db.startswith(home + "/"):
    print(pid)' "$lock" "$home" 2>/dev/null || true)"
    if [ -n "$pid" ]; then printf '%s' "$pid"; return 0; fi
  done
  return 0
}

# Stop a runtime for this variant that we did not start (no pidfile) — e.g. one
# launched by hand. Without this, `up` would pick a different port and start a
# second runtime against the same data dir, causing the very lock contention
# this skill exists to prevent.
reclaim_variant_runtime() {
  local lpid
  lpid="$(variant_runtime_pid)"
  if [ -n "$lpid" ] && kill -0 "$lpid" 2>/dev/null; then
    echo "  runtime: reclaiming pre-existing runtime for this variant (pid $lpid)"
    RECLAIMED=1
    stop_one "$lpid" "runtime(pre-existing)" || true
  fi
}

# Electron's npm package, wherever npm put it: the exact pin in
# desktop/package.json is hoisted to node_modules.
electron_dir() {
  local dir
  for dir in "$DESKTOP_STACK/apps/desktop/node_modules/electron" "$DESKTOP_STACK/node_modules/electron"; do
    if [ -f "$dir/package.json" ]; then
      echo "$dir"
      return 0
    fi
  done
  return 1
}

# The unpacked Electron executable, if its binary has been downloaded.
electron_binary() {
  local dir executable
  dir="$(electron_dir)" || return 1
  [ -f "$dir/path.txt" ] || return 1
  executable="$dir/dist/$(cat "$dir/path.txt")"
  [ -e "$executable" ] || return 1
  echo "$executable"
}

# Stop Electron processes belonging to this worktree's desktop build. The
# binary path is worktree-unique, so this cannot match another checkout or the
# packaged app.
reclaim_variant_desktop() {
  local dir pat p remaining=0
  # Without the package there is no binary to match, and an empty pattern
  # would match every process.
  dir="$(electron_dir)" || return 0
  pat="$dir/dist"
  for p in $(pgrep -f "$pat" 2>/dev/null || true); do
    if kill -0 "$p" 2>/dev/null; then
      echo "  desktop: reclaiming pre-existing Electron for this worktree (pid $p)"
      kill_tree "$p" TERM
      remaining=1
    fi
  done
  [ "$remaining" = "1" ] || return 0
  sleep 3
  for p in $(pgrep -f "$pat" 2>/dev/null || true); do
    kill_tree "$p" KILL 2>/dev/null || true
  done
}

# One-shot migration from the pre-relocation $HOME location. Copies the small
# irreplaceable state (sqlite DBs with their -wal/-shm, auth-store, logs,
# memory, workspaces, data-meta.json) and deliberately skips runtime/: that is
# the ~440MB managed-mode prereq toolchain plus download cache, regenerable and
# not worth putting in a repo. Never deletes the source. Must run after do_stop
# so no database is being written mid-copy.
migrate_legacy_home() {
  [ -d "$LEGACY_HOME" ] || return 0
  [ "$LEGACY_HOME" = "$DEV_HOME" ] && return 0
  [ -f "$LEGACY_HOME/cairnly.db" ] || return 0
  [ -f "$DEV_HOME/cairnly.db" ] && return 0   # already migrated

  mkdir -p "$DEV_HOME"
  local entry name copied=0
  for entry in "$LEGACY_HOME"/* "$LEGACY_HOME"/.[!.]*; do
    [ -e "$entry" ] || continue
    name="${entry##*/}"
    [ "$name" = "runtime" ] && continue
    if cp -Rp "$entry" "$DEV_HOME/" 2>/dev/null; then copied=$((copied + 1)); fi
  done
  if [ "$copied" -gt 0 ]; then
    echo "Migrated $copied item(s) into the repo-local home:"
    echo "  from: $LEGACY_HOME"
    echo "  to:   $DEV_HOME"
    echo "  (skipped runtime/: regenerable toolchain + download cache)"
    echo "  Source left in place. Remove it with: ${0##*/} clean --all --yes"
  fi

  # The auth-store's FileTreeStore metadata (auth-info.json) embeds the
  # absolute collection directory, so the copy still points at $LEGACY_HOME.
  # The store's path-containment check rejects every lookup as "resolves
  # outside the allowed directory" until the field matches the new root.
  if [ -f "$DEV_HOME/auth-store/auth-info.json" ] && ! python3 - "$LEGACY_HOME" "$DEV_HOME" <<'PY'
import json, sys
legacy, dev = sys.argv[1], sys.argv[2]
path = f"{dev}/auth-store/auth-info.json"
with open(path) as f:
    data = json.load(f)
directory = data.get("directory", "")
if directory.startswith(legacy):
    data["directory"] = dev + directory[len(legacy):]
    with open(path, "w") as f:
        json.dump(data, f)
    print(f"  (rewrote auth-store/auth-info.json -> {data['directory']})")
PY
  then
    echo "WARNING: could not rewrite $DEV_HOME/auth-store/auth-info.json;" >&2
    echo "         auth lookups may fail with 'resolves outside the allowed directory'" >&2
  fi
}

do_stop() {
  local rpid dpid port recorded=0 i
  rpid="$(read_pid "$RUNTIME_PID_FILE" || true)"
  dpid="$(read_pid "$DESKTOP_PID_FILE" || true)"
  port="$(current_port)"
  RECLAIMED=0

  if [ -n "$rpid" ] || [ -n "$dpid" ]; then
    echo "Stopping desktop dev stack (variant '$SUFFIX')..."
    stop_one "$dpid" "desktop" || true
    stop_one "$rpid" "runtime" || true
    rm -f "$RUNTIME_PID_FILE" "$DESKTOP_PID_FILE"
    recorded=1
  fi
  # The CDP port is only meaningful while the desktop runs; drop it so `status`
  # stops advertising an attach target that no longer exists.
  rm -f "$STATE_DIR/cdp-port"

  # Reclaim runs unconditionally — including when there is no pidfile. A runtime
  # started by hand, or an Electron window left by an earlier session, must not
  # survive into `up`: a second runtime against the same data dir is refused by
  # the daemon and the start would hang waiting on a port that never binds.
  # Scoped by variant data dir and worktree binary path, never by port.
  reclaim_variant_desktop
  reclaim_variant_runtime

  # Give the kernel a moment to release the listening socket.
  for i in 1 2 3 4 5; do
    port_free "$port" && break
    sleep 1
  done

  if [ "$recorded" = "0" ] && [ "$RECLAIMED" = "0" ]; then
    echo "No stack was running for variant '$SUFFIX'."
  fi

  # Scoped safety: never kill a foreign holder of the port. Other worktrees and
  # the live Cairnly install run their own runtimes.
  if ! port_free "$port"; then
    local holder
    holder="$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null | head -1 || true)"
    echo "WARNING: port $port is still held by pid ${holder:-unknown}, which this" >&2
    echo "         skill did not start. Leaving it alone. Inspect with:" >&2
    echo "           ps -p ${holder:-0} -o command=" >&2
  fi
}

# Delete everything this skill creates for this variant. Requires --yes:
# deletion is irreversible, so it prints its targets and exits otherwise.
do_clean() {
  local all=0 yes=0 a udir flag=""
  for a in "$@"; do
    case "$a" in
      --all) all=1 ;;
      --yes|-y) yes=1 ;;
      *) echo "Unknown option: $a (expected --all and/or --yes)" >&2; return 1 ;;
    esac
  done

  # Hard guard: only ever rm -rf inside the repo-local generated tree, unless
  # the caller explicitly widened the clean with --all.
  case "$DEV_HOME" in
    "$GEN_DIR"/*) ;;
    *) echo "ERROR: refusing to delete DEV_HOME=$DEV_HOME" >&2
       echo "       It is not under $GEN_DIR. Remove it manually if intended." >&2
       return 1 ;;
  esac

  udir="$(electron_user_data_dir)"
  echo "clean will delete, for variant '$SUFFIX':"
  echo "  $DEV_HOME"
  if [ "$all" = "1" ]; then
    echo "  $LEGACY_HOME            (pre-relocation home)"
    if [ -n "$udir" ]; then
      echo "  $udir            (Electron userData: window state, mr-checkouts)"
    fi
  fi
  echo "The stack is stopped first."

  if [ "$yes" != "1" ]; then
    [ "$all" = "1" ] && flag=" --all"
    echo
    echo "Nothing deleted yet. Confirm with:"
    echo "  ${0##*/} clean --yes$flag"
    return 0
  fi

  do_stop || true
  rm -rf "$DEV_HOME"
  echo "Deleted $DEV_HOME"
  if [ "$all" = "1" ]; then
    if [ -d "$LEGACY_HOME" ]; then
      rm -rf "$LEGACY_HOME"
      echo "Deleted $LEGACY_HOME"
    fi
    if [ -n "$udir" ] && [ -d "$udir" ]; then
      rm -rf "$udir"
      echo "Deleted $udir"
    fi
  fi
}

start_runtime() {
  local port="$1"
  echo "Starting runtime on port $port (variant '$SUFFIX')..."
  (
    cd "$RUNTIME_DIR"
    iso_env \
      CAIRNLY_VARIANT_FILE="$VARIANT_FILE" \
      DEV_MODE=true \
      RUNTIME_API_GATEWAY_URL="$GATEWAY_URL" \
      RUNTIME_REGISTRY_URL="$REGISTRY_URL" \
      RUNTIME_SUPABASE_URL="$SUPABASE_URL_VALUE" \
      RUNTIME_SUPABASE_ANON_KEY="$SUPABASE_ANON_KEY_VALUE" \
      WEB_CLIENT_URL="$WEB_URL" \
      CAIRNLY_MESH_SECRET="$MESH_SECRET" \
      nohup uv run python -m local_runtime serve --reload --port "$port" \
      > "$RUNTIME_LOG" 2>&1 < /dev/null &
    echo $! > "$RUNTIME_PID_FILE"
  )
}

start_desktop() {
  local port="$1"
  # A 2nd arg is a CDP port: expose the renderer for Playwright attach.
  # electron-vite's own `--remoteDebuggingPort` flag — no product-code change.
  local cdp_port="${2:-}" dev_args=()
  if [ -n "$cdp_port" ]; then
    echo "Starting desktop (attached to http://127.0.0.1:$port; CDP on $cdp_port)..."
    echo "$cdp_port" > "$STATE_DIR/cdp-port"
    dev_args=(-- "--remoteDebuggingPort=$cdp_port")
  else
    echo "Starting desktop (attached to http://127.0.0.1:$port)..."
    rm -f "$STATE_DIR/cdp-port"
  fi
  (
    cd "$DESKTOP_STACK"
    iso_env \
      CAIRNLY_VARIANT_FILE="$VARIANT_FILE" \
      CAIRNLY_RUNTIME_URL="http://127.0.0.1:$port" \
      DEV_MODE=true \
      RUNTIME_API_GATEWAY_URL="$GATEWAY_URL" \
      RUNTIME_REGISTRY_URL="$REGISTRY_URL" \
      RUNTIME_SUPABASE_URL="$SUPABASE_URL_VALUE" \
      RUNTIME_SUPABASE_ANON_KEY="$SUPABASE_ANON_KEY_VALUE" \
      WEB_CLIENT_URL="$WEB_URL" \
      CAIRNLY_MESH_SECRET="$MESH_SECRET" \
      nohup pnpm --filter cairnly-desktop-client run dev ${dev_args[@]+"${dev_args[@]}"} \
      > "$DESKTOP_LOG" 2>&1 < /dev/null &
    echo $! > "$DESKTOP_PID_FILE"
  )
}

# Confirm the CDP endpoint answers before claiming debug mode is ready.
# Checks the payload, not just a 200: any HTTP response is not proof that this is
# a Chromium DevTools endpoint (a stray server on the port would also answer).
wait_cdp() {
  local port="$1" waited=0 limit=20 body
  printf "Waiting for CDP on %s" "$port"
  while [ "$waited" -lt "$limit" ]; do
    body="$(curl --connect-timeout 1 --max-time 2 -fsS "http://127.0.0.1:$port/json/version" 2>/dev/null || true)"
    if printf '%s' "$body" | grep -q 'webSocketDebuggerUrl'; then
      echo " ready (${waited}s)"
      return 0
    fi
    printf "."
    sleep 1
    waited=$((waited + 1))
  done
  echo " not answering on $port" >&2
  echo "  The desktop may still be booting; check: $DESKTOP_LOG" >&2
  echo "  Verify --remoteDebuggingPort reached electron-vite (see the dev command in that log)." >&2
  return 1
}

wait_ready() {
  local url="http://127.0.0.1:$1/ready" waited=0 limit="${HEALTH_WAIT_SECONDS:-90}"
  printf "Waiting for runtime"
  while [ "$waited" -lt "$limit" ]; do
    if curl --connect-timeout 1 --max-time 2 -fsS "$url" >/dev/null 2>&1; then
      echo " ready (${waited}s)"
      return 0
    fi
    # Fail fast on a refusal instead of burning the whole timeout: the daemon
    # declines to start when another runtime already owns this data dir.
    if grep -qE "Runtime daemon already running|runtime_storage_owned" "$RUNTIME_LOG" 2>/dev/null; then
      echo " REFUSED — another runtime already owns $DATA_DIR" >&2
      echo "         Stop it (${0##*/} stop) or check who holds the lock:" >&2
      echo "           ${0##*/} doctor" >&2
      return 1
    fi
    printf "."
    sleep 1
    waited=$((waited + 1))
  done
  echo " NOT ready after ${limit}s" >&2
  return 1
}

wait_desktop() {
  local waited=0 limit="${DESKTOP_WAIT_SECONDS:-150}"
  printf "Waiting for Electron"
  while [ "$waited" -lt "$limit" ]; do
    if grep -qE "Runtime is ready|Runtime ready at" "$DESKTOP_LOG" 2>/dev/null; then
      echo " attached (${waited}s)"
      return 0
    fi
    if grep -qE "App threw an error during load" "$DESKTOP_LOG" 2>/dev/null; then
      echo " FAILED to load" >&2
      return 1
    fi
    printf "."
    sleep 2
    waited=$((waited + 2))
  done
  echo " not attached after ${limit}s" >&2
  return 1
}

renderer_port() {
  grep -oE "localhost:[0-9]+/" "$DESKTOP_LOG" 2>/dev/null | head -1 | grep -oE "[0-9]+" || true
}

# Parse `db=<path>` from the daemon-start line. Two hazards, both silent:
#   - a `[^ ]+` pattern truncates at the first space, and repo paths routinely
#     contain spaces (this worktree's does);
#   - structlog quotes values that contain spaces, so the captured text arrives
#     as db='/path with spaces/cairnly.db' and the quotes must be stripped before
#     any prefix comparison, or the isolation check reports a false LEAK.
# Capture up to the next ` key=` token, then unquote.
resolved_db_path() {
  [ -f "$RUNTIME_LOG" ] || return 0
  python3 -c '
import re, sys
pat = re.compile(r"db=(.+?)(?=\s+[A-Za-z_][A-Za-z0-9_]*=)")
try:
    fh = open(sys.argv[1], encoding="utf-8", errors="replace")
except OSError:
    sys.exit(0)
with fh:
    for line in fh:
        if "Runtime daemon starting" in line:
            m = pat.search(line)
            if m:
                v = m.group(1).strip()
                if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"\x27":
                    v = v[1:-1]
                print(v)
            break
' "$RUNTIME_LOG" 2>/dev/null || true
}

# ---------------------------------------------------------------------------
# Subcommands
# ---------------------------------------------------------------------------

do_up() {
  local cdp_port="${1:-}"
  load_hosted_urls
  mkdir -p "$STATE_DIR"
  write_variant

  # Dependency sync runs FIRST, before any shim verification. On a fresh checkout
  # node_modules/ws is absent, so write_ws_shims cannot create the shims and
  # verify_ws_shims necessarily fails — previously that check exited the script
  # BEFORE this block, making SYNC_DEPS=1 unreachable and a fresh `up` impossible
  # to satisfy without a manual pnpm install.
  if [ "${SYNC_DEPS:-0}" = "1" ]; then
    echo "Syncing desktop dependencies (SYNC_DEPS=1)..."
    ppnpm install --dir "$DESKTOP_STACK"
  fi

  write_ws_shims
  if ! verify_ws_shims; then
    if [ ! -d "$DESKTOP_STACK/node_modules/ws" ]; then
      # Distinguish "dependencies are missing" from "the shims are broken": the
      # first is a setup step, the second is a real fault worth stopping for.
      echo "ERROR: desktop dependencies are not installed (no node_modules/ws)." >&2
      echo "       Install them, then re-run:" >&2
      echo "         SYNC_DEPS=1 ${0##*/} up" >&2
      exit 1
    fi
    echo "ERROR: ws shims present but failing self-check. Delete" >&2
    echo "       $DESKTOP_STACK/node_modules/bufferutil and .../utf-8-validate," >&2
    echo "       then re-run: ${0##*/} up" >&2
    exit 1
  fi

  # Electron has no install script since 42, and electron-vite only reads the
  # binary's path, so fetch it here. A no-op once it is unpacked.
  if ! electron_binary >/dev/null; then
    echo "Downloading Electron's binary..."
    if ! (cd "$DESKTOP_STACK/apps/desktop" && pnpm exec install-electron) || ! electron_binary >/dev/null; then
      echo "ERROR: Electron is not unpacked and its download failed." >&2
      echo "       Retry: (cd apps/desktop && pnpm exec install-electron)" >&2
      echo "       See REFERENCE.md § 'Electron is not unpacked'." >&2
      exit 1
    fi
  fi

  # Show what was reclaimed: a hand-started runtime or a leftover Electron window
  # is exactly the state that makes the next start fail.
  do_stop || true

  # Relocation safety: the home now lives inside the repo, so it MUST be
  # git-ignored. Never let a sqlite DB or auth token become committable.
  if ! git -C "$REPO_ROOT" check-ignore -q "$DEV_HOME" 2>/dev/null; then
    echo "ERROR: DEV_HOME is not git-ignored: $DEV_HOME" >&2
    echo "       Putting runtime data in the repo is only safe while git ignores" >&2
    echo "       it. Default location is under .generated/," >&2
    echo "       which .gitignore already excludes. If you set CAIRNLY_DEV_HOME," >&2
    echo "       add that path to .gitignore first." >&2
    exit 1
  fi

  migrate_legacy_home

  local port desktop_ok=0
  port="$(pick_port)"
  echo "$port" > "$PORT_FILE"

  start_runtime "$port"
  if ! wait_ready "$port"; then
    echo "--- last 25 runtime log lines ---" >&2
    tail -25 "$RUNTIME_LOG" >&2 || true
    exit 1
  fi

  start_desktop "$port" "$cdp_port"
  if wait_desktop; then desktop_ok=1; fi

  echo
  do_status
  if [ "$desktop_ok" != "1" ]; then
    echo
    echo "Desktop did not confirm attachment; inspect: $DESKTOP_LOG" >&2
    exit 1
  fi

  if [ -n "$cdp_port" ]; then
    echo
    if wait_cdp "$cdp_port"; then
      echo "CDP is exposed for UI inspection — attach with:"
      echo "  npx -y @playwright/cli -s=cairnly attach --cdp http://127.0.0.1:$cdp_port"
      echo "Then: -s=cairnly snapshot | screenshot | console | eval '<fn>'"
      echo "See the electron-ui-debug skill for the full workflow and its limits."
    else
      # Do not claim success: the stack is up but the port a caller was told to
      # use is not answering, so `debug` fails loudly (stop it with `stop`).
      echo "ERROR: stack started but CDP did not come up on $cdp_port." >&2
      echo "       The app is running without a usable debug port; inspect:" >&2
      echo "         $DESKTOP_LOG" >&2
      echo "       Common cause: the value never reached electron-vite. Stop with:" >&2
      echo "         ${0##*/} stop" >&2
      exit 1
    fi
  fi
}

do_status() {
  local rpid dpid port rend db leaked health size cdp
  rpid="$(read_pid "$RUNTIME_PID_FILE" || true)"
  dpid="$(read_pid "$DESKTOP_PID_FILE" || true)"
  port="$(current_port)"
  rend="$(renderer_port)"
  db="$(resolved_db_path)"

  echo "Desktop dev stack — variant '$SUFFIX'"
  if git -C "$REPO_ROOT" check-ignore -q "$DEV_HOME" 2>/dev/null; then
    echo "  home:       $DATA_DIR (in repo, git-ignored)"
  else
    echo "  home:       $DATA_DIR (NOT git-ignored — do not commit)"
  fi
  if [ -d "$DATA_DIR" ]; then
    size="$(du -sh "$DATA_DIR" 2>/dev/null | cut -f1)"
    echo "  home size:  ${size:-?}"
  fi
  if [ -d "$LEGACY_HOME" ]; then
    size="$(du -sh "$LEGACY_HOME" 2>/dev/null | cut -f1)"
    echo "  legacy:     $LEGACY_HOME (${size:-?}) — remove with: ${0##*/} clean --all --yes"
  fi
  printf "  runtime:    "
  if pid_alive "$rpid"; then echo "running (pid $rpid) on port $port"; else echo "not running"; fi
  printf "  desktop:    "
  if pid_alive "$dpid"; then echo "running (pid $dpid)"; else echo "not running"; fi
  echo "  renderer:   ${rend:-unknown} (dev server port drifts; read it here)"
  if [ -f "$STATE_DIR/cdp-port" ]; then
    cdp="$(cat "$STATE_DIR/cdp-port" 2>/dev/null)"
    if [ -n "$cdp" ] && curl --connect-timeout 1 --max-time 2 -fsS "http://127.0.0.1:$cdp/json/version" 2>/dev/null | grep -q 'webSocketDebuggerUrl'; then
      echo "  cdp:        $cdp (renderer exposed — attach: @playwright/cli -s=cairnly attach --cdp http://127.0.0.1:$cdp)"
    else
      echo "  cdp:        ${cdp:-?} (recorded, not answering)"
    fi
  fi

  if pid_alive "$rpid"; then
    health="$(curl -s --max-time 5 "http://127.0.0.1:$port/health" 2>/dev/null || true)"
    if [ -n "$health" ]; then
      printf '%s' "$health" | python3 -c '
import json, sys
d = json.load(sys.stdin)
c = d.get("connectivity", {}).get("effective", {})
print("  health:     ok={} variant={} pid={}".format(d.get("ok"), d.get("variant"), d.get("pid")))
print("  hosted:     gateway={} auth={}".format(c.get("gateway_reachable"), c.get("auth_reachable")))
' 2>/dev/null || echo "  health:     unparseable response"
    else
      echo "  health:     no response"
    fi
  fi

  # Isolation proof: the runtime must resolve its DB inside this variant's home.
  # Report UNKNOWN rather than staying silent when the path cannot be parsed —
  # a silently skipped safety check is worse than a noisy one.
  if [ -n "$db" ]; then
    case "$db" in
      "$DATA_DIR"/*) echo "  isolation:  OK — db=$db" ;;
      *)             echo "  isolation:  LEAK — db=$db is outside $DATA_DIR" ;;
    esac
  elif pid_alive "$rpid"; then
    echo "  isolation:  UNKNOWN — could not parse db= from $RUNTIME_LOG"
  fi

  leaked="$(leaked_vars)"
  if [ -n "$leaked" ]; then
    echo "  ambient:    inherited from a live install: ${leaked}(overridden at launch)"
  fi
}

do_logs() {
  # Quoted array, not a space-joined string: repo paths routinely contain spaces
  # (worktree directories especially), and word-splitting shreds them.
  local files
  files=()
  [ -f "$RUNTIME_LOG" ] && files+=("$RUNTIME_LOG")
  [ -f "$DESKTOP_LOG" ] && files+=("$DESKTOP_LOG")
  if [ "${#files[@]}" -eq 0 ]; then
    echo "No logs in $STATE_DIR."
    return 0
  fi
  echo "Tailing ${#files[@]} log file(s) — Ctrl-C to stop"
  tail -n 40 -f "${files[@]}"
}

do_doctor() {
  local fail=0
  ok()   { printf '  [ ok ]   %s\n' "$1"; }
  bad()  { printf '  [FAIL]   %s\n' "$1"; fail=1; }
  warn() { printf '  [warn]   %s\n' "$1"; }

  echo "Doctor — variant '$SUFFIX'"

  local c
  for c in node pnpm uv curl lsof python3; do
    if command -v "$c" >/dev/null 2>&1; then ok "$c: $(command -v "$c")"; else bad "$c not on PATH"; fi
  done

  if [ -d "$DESKTOP_STACK/node_modules/ws" ]; then
    ok "node_modules/ws present"
  else
    bad "node_modules/ws missing — run: ppnpm install"
  fi

  if verify_ws_shims; then
    ok "ws shims installed and self-check passing"
  elif [ -f "$DESKTOP_STACK/node_modules/bufferutil/index.js" ]; then
    bad "ws shims present but self-check FAILED — delete node_modules/bufferutil and node_modules/utf-8-validate, then re-run up"
  else
    bad "ws shims missing — Electron will crash with 'Could not resolve \"bufferutil\"'. Run: ${0##*/} up"
  fi

  if electron_binary >/dev/null; then
    local ever
    ever="$(node -e "console.log(require('$(electron_dir)/package.json').version)" 2>/dev/null || echo '?')"
    ok "Electron unpacked ($ever)"
  else
    bad "Electron not unpacked — up downloads it; see REFERENCE.md"
  fi

  if [ -f "$TEMPLATE_VARIANT" ]; then ok "variant template present"; else bad "variant template missing: $TEMPLATE_VARIANT"; fi
  if [ -f "$VARIANT_FILE" ]; then ok "variant manifest: $VARIANT_FILE"; else warn "variant manifest not generated yet (up will create it)"; fi

  if git -C "$REPO_ROOT" check-ignore -q "$DEV_HOME" 2>/dev/null; then
    ok "dev home inside repo and git-ignored: $DEV_HOME"
  else
    bad "dev home is NOT git-ignored: $DEV_HOME — up refuses to start until it is"
  fi

  if [ -d "$LEGACY_HOME" ]; then
    local lsize
    lsize="$(du -sh "$LEGACY_HOME" 2>/dev/null | cut -f1)"
    warn "pre-relocation home still present: $LEGACY_HOME (${lsize:-?}) — up migrates the data, then clean --all --yes removes it"
  fi

  local gw
  gw="$(infra_get RUNTIME_API_GATEWAY_URL)"
  if [ -n "$gw" ]; then
    ok "infra.env readable (gateway=$gw)"
  else
    bad "infra.env missing RUNTIME_API_GATEWAY_URL — hosted URLs unavailable"
  fi

  if grep -qE '^DEV_MODE=false' "$INFRA_ENV" 2>/dev/null; then
    ok "infra.env sets DEV_MODE=false — this skill overrides it to true"
  fi

  local leaked
  leaked="$(leaked_vars)"
  if [ -n "$leaked" ]; then
    warn "ambient vars from a live install: ${leaked}(scrubbed at launch; never start the runtime manually without iso_env)"
  else
    ok "no ambient CAIRNLY_*/PYAPP leakage in this shell"
  fi

  local port holder cmd mypid
  port="$(current_port)"
  if port_free "$port"; then
    ok "port $port free"
  else
    holder="$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null | head -1 || true)"
    cmd="$(ps -p "${holder:-0}" -o command= 2>/dev/null | cut -c1-90 || true)"
    mypid="$(read_pid "$RUNTIME_PID_FILE" || true)"
    if [ -n "$holder" ] && [ "$holder" = "$mypid" ]; then
      ok "port $port held by our runtime (pid $holder)"
    elif [ -n "$holder" ] && [ "$holder" = "$(variant_runtime_pid)" ]; then
      warn "port $port held by a runtime for this variant (pid $holder) that this skill did not record — up will reclaim and stop it"
    else
      warn "port $port held by pid ${holder:-?}: ${cmd:-unknown} — belongs to another checkout or the live install; up will pick the next free port and leave it alone"
    fi
  fi

  # Stale lock: the runtime reclaims it when the recorded pid is dead. Checks
  # both the repo-local home and the pre-relocation one.
  local lock lpid lhome
  for lhome in "$DATA_DIR" "$LEGACY_HOME"; do
    lock="$(ls -1 "$lhome"/runtime/instances/*/runtime.lock 2>/dev/null | head -1 || true)"
    [ -n "$lock" ] || continue
    lpid="$(python3 -c "import json,sys;print(json.load(open(sys.argv[1])).get('pid',''))" "$lock" 2>/dev/null || true)"
    if [ -n "$lpid" ] && kill -0 "$lpid" 2>/dev/null; then
      warn "lock under ${lhome} held by live pid $lpid — this variant's own runtime; up reclaims it"
    else
      ok "lock under ${lhome} is stale (pid ${lpid:-?} dead) — runtime reclaims it automatically"
    fi
  done

  # Foreign runtimes: informational only, never touched. Classified by cwd,
  # not command line — wrapper shells carry relative paths and would be
  # misreported as foreign.
  local foreign p pcwd
  foreign=""
  for p in $(pgrep -f 'local_runtime serve' 2>/dev/null || true); do
    pcwd="$(proc_cwd "$p")"
    case "$pcwd" in
      "$REPO_ROOT"*) ;;
      "") ;;
      *) foreign="$foreign$p " ;;
    esac
  done
  if [ -n "$foreign" ]; then
    warn "other runtimes running (left untouched): pids $foreign"
  fi

  echo
  if [ "$fail" = "0" ]; then
    echo "Doctor: no blocking problems found."
    return 0
  fi
  echo "Doctor: blocking problems found (see FAIL above)."
  return 1
}

# Start the stack with the renderer exposed over CDP for UI inspection.
# Reuses do_up's preflight by delegating to it with a CDP port.
do_debug() {
  local cdp_port="${1:-${CAIRNLY_CDP_PORT:-9222}}"
  # `port_free` shells out to lsof, so a non-numeric value would fail there with
  # an opaque error (and `set -u` makes an empty "$1" the common path).
  case "$cdp_port" in
    ''|*[!0-9]*)
      echo "ERROR: CDP port must be a number, got '$cdp_port'" >&2
      echo "       Usage: ${0##*/} debug [port]   (default ${CAIRNLY_CDP_PORT:-9222})" >&2
      exit 1
      ;;
  esac
  # `0` is not a usable CDP port (the OS would pick one, so the URL we print and
  # record would be wrong) and >65535 is out of range. Without this, an invalid
  # value used to start the whole stack and then report success.
  if [ "$cdp_port" -lt 1 ] || [ "$cdp_port" -gt 65535 ]; then
    echo "ERROR: CDP port must be between 1 and 65535, got $cdp_port" >&2
    echo "       Usage: ${0##*/} debug [port]   (default ${CAIRNLY_CDP_PORT:-9222})" >&2
    exit 1
  fi
  # The runtime takes the first free port at/after DESKTOP_RUNTIME_PORT, so a CDP
  # port in that range would race it (or be taken by it) mid-start.
  local rt_want="${DESKTOP_RUNTIME_PORT:-54321}"
  if [ "$cdp_port" -ge "$rt_want" ] && [ "$cdp_port" -le $((rt_want + 100)) ]; then
    echo "ERROR: CDP port $cdp_port falls in the runtime port scan range" >&2
    echo "       ($rt_want..$((rt_want + 100))). Pick a CDP port outside it." >&2
    exit 1
  fi
  if ! port_free "$cdp_port"; then
    echo "ERROR: CDP port $cdp_port is already in use." >&2
    echo "       Another debug session (or another checkout) holds it." >&2
    echo "       Pick another: ${0##*/} debug <port>" >&2
    exit 1
  fi
  do_up "$cdp_port"
}

usage() {
  cat <<EOF
Usage: ${0##*/} <command>

Commands:
  up       Start runtime + desktop (idempotent; stops a previous stack first)
  debug [port]
           Same as 'up' but also exposes the renderer over CDP (default 9222)
           so Playwright can attach and inspect the real UI. See the
           electron-ui-debug skill.
  status   Show pids, ports, health, hosted reachability, and isolation proof
  logs     Tail the runtime and desktop logs
  stop     Stop only the processes this skill started
  clean    Delete this variant's state (prints targets; needs --yes to act)
           --all also removes the pre-relocation \$HOME dir and Electron userData
  shims    Restore the ws optional-peer shims (deleted by every pnpm install)
           without touching a running stack
  doctor   Diagnose a failing start (shims, Electron, ports, env leaks, locks)

Environment:
  CAIRNLY_DEV_SUFFIX          variant identity suffix (default: hash of worktree path,
                          or an existing generated variant so login state survives)
  CAIRNLY_DEV_HOME            where all stack state lives (default: inside the repo at
                          .generated/dev-home/<suffix>, git-ignored,
                          so deleting the worktree cleans up completely)
  DESKTOP_RUNTIME_PORT    attached runtime port (default 54321, else next free)
  SYNC_DEPS=1             run pnpm install first (shims are re-applied after)
  HEALTH_WAIT_SECONDS     runtime readiness timeout (default 90)
  DESKTOP_WAIT_SECONDS    desktop attachment timeout (default 150)

State:  $STATE_DIR
Home:   $DATA_DIR
Legacy: $LEGACY_HOME
EOF
}

case "${1:-}" in
  up) do_up ;;
  debug) shift; do_debug "$@" ;;
  status) do_status ;;
  logs) do_logs ;;
  stop) do_stop ;;
  clean) shift; do_clean "$@" ;;
  shims)
    # Restore the ws optional-peer shims without touching a running stack —
    # `pnpm install` deletes them, and both the dev bundler and production
    # builds need them.
    write_ws_shims
    if verify_ws_shims; then
      echo "ws shims OK (self-check passed)"
    else
      echo "ws shims FAILED self-check" >&2
      exit 1
    fi
    ;;
  doctor) do_doctor ;;
  -h|--help|help|"") usage ;;
  *) usage; exit 1 ;;
esac
