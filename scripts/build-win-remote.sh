#!/usr/bin/env bash
#
# Build the Windows desktop installer on a remote x86_64 Linux host.
#
# Why: the Windows NSIS build needs Wine (makensis/rcedit/signtool), and Wine
# crashes under x86 emulation on Apple-Silicon macOS (16 KB host pages vs Wine's
# 4 KB assumption). On a native x86_64 Linux box Wine runs fine, so we offload
# the Windows build there and rsync the artifacts back. It reuses the SAME
# release-CLI flow as the local linux build (electronuserland/builder:wine +
# `release-cli build-desktop`) — no separate CI matrix needed.
#
# What it does:
#   1. rsync the repository source (including the root infra.env) to the runner
#   2. docker run the Wine image on the runner -> `build-desktop --platforms=win`
#   3. rsync the produced installer(s) back into apps/desktop/release/
#
# Usage:
#   scripts/build-win-remote.sh user@host
#   CAIRNLY_BUILD_HOST=user@host scripts/build-win-remote.sh
#
# Config (env vars, all optional except the host):
#   CAIRNLY_BUILD_HOST          user@host of the x86_64 Linux runner (or pass as $1)
#   CAIRNLY_REMOTE_DIR          remote build dir name under $HOME (default: cairnly-build)
#   CAIRNLY_DESKTOP_PLATFORMS   default: win   (use "win,linux" to also build linux there)
#   CAIRNLY_WIN_ARCH            default: x64
#   CAIRNLY_LINUX_ARCH          default: x64,arm64   (only used if linux is requested)
#   RELEASE_CHANNEL         default: beta   (stable|beta)
#   RELEASE_SIGNING_REQUIRED default: 0   (1 = require signing; needs certs on the runner)
#   BUILDER_IMAGE           default: electronuserland/builder:wine
#
# Auth: SSH key by default. For password auth, install sshpass and export
#   SSHPASS=...   (the script auto-uses `sshpass -e` when SSHPASS is set).
#
# Runner requirements: x86_64, Docker (daemon reachable by the SSH user, i.e.
# in the `docker` group), outbound internet (first run pulls the ~4.7 GB image +
# npm/electron deps; cached afterward via named volumes), git. No Node needed on
# the host — everything runs inside the container.

set -euo pipefail

# ── Resolve paths ────────────────────────────────────────────────────────────
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# ── Config ───────────────────────────────────────────────────────────────────
HOST="${1:-${CAIRNLY_BUILD_HOST:-}}"
REMOTE_DIR="${CAIRNLY_REMOTE_DIR:-cairnly-build}"
PLATFORMS="${CAIRNLY_DESKTOP_PLATFORMS:-win}"
WIN_ARCH="${CAIRNLY_WIN_ARCH:-x64}"
LINUX_ARCH="${CAIRNLY_LINUX_ARCH:-x64,arm64}"
CHANNEL="${RELEASE_CHANNEL:-beta}"
SIGNING="${RELEASE_SIGNING_REQUIRED:-0}"
BUILDER_IMAGE="${BUILDER_IMAGE:-electronuserland/builder:wine}"

if [[ -z "$HOST" ]]; then
  echo "ERROR: no runner host. Pass user@host as the first arg or set CAIRNLY_BUILD_HOST." >&2
  echo "Usage: scripts/build-win-remote.sh user@host" >&2
  exit 2
fi

log() { printf '\n\033[1;34m[build-win-remote]\033[0m %s\n' "$*"; }

# ── SSH / rsync transport (handles optional sshpass) ─────────────────────────
SSH_OPTS=(-o StrictHostKeyChecking=accept-new -o LogLevel=ERROR
          -o ServerAliveInterval=30 -o ServerAliveCountMax=10)
if [[ -n "${SSHPASS:-}" ]]; then
  command -v sshpass >/dev/null 2>&1 || { echo "ERROR: SSHPASS is set but sshpass is not installed (brew install sshpass)." >&2; exit 2; }
  SSH=(sshpass -e ssh "${SSH_OPTS[@]}")
  RSH="sshpass -e ssh ${SSH_OPTS[*]}"
else
  SSH=(ssh "${SSH_OPTS[@]}")
  RSH="ssh ${SSH_OPTS[*]}"
fi
remote() { "${SSH[@]}" "$HOST" "$@"; }

# ── Preflight: arch + docker on the runner ───────────────────────────────────
log "Preflight on $HOST"
# `|| true`: read returns non-zero at EOF; the trailing \n makes it succeed, the
# guard is belt-and-suspenders so a bad SSH connection fails with a clear message.
read -r REMOTE_HOME REMOTE_ARCH < <(remote 'printf "%s %s\n" "$HOME" "$(uname -m)"') || true
if [[ -z "$REMOTE_HOME" || -z "$REMOTE_ARCH" ]]; then
  echo "ERROR: could not reach $HOST over SSH (check host, auth, or set SSHPASS)." >&2
  exit 1
fi
if [[ "$REMOTE_ARCH" != "x86_64" && "$REMOTE_ARCH" != "amd64" ]]; then
  echo "ERROR: runner arch is '$REMOTE_ARCH', not x86_64. Wine needs a real x86_64 host." >&2
  exit 1
fi
remote 'docker info >/dev/null 2>&1' || { echo "ERROR: docker not usable as $HOST (in the docker group? daemon running?)." >&2; exit 1; }
REMOTE_BASE="$REMOTE_HOME/$REMOTE_DIR"
echo "  arch=$REMOTE_ARCH  docker=ok  remote=$REMOTE_BASE  platforms=$PLATFORMS  channel=$CHANNEL"

# ── 1. Sync source + infra.env to the runner ─────────────────────────────────
log "Syncing source -> $HOST:$REMOTE_BASE/"
remote "mkdir -p '$REMOTE_BASE'"
# Keep top-level release/ synced: it contains committed prereq lock/schema files
# consumed by electron-builder extraResources. Only apps/desktop/release/ is generated
# packaging output and should be omitted from the source sync.
rsync -az --delete -e "$RSH" \
  --exclude '.git' --exclude 'node_modules' --exclude '/apps/desktop/release/' --exclude '/artifacts/' --exclude '.env.local' --exclude 'out' \
  --exclude 'dist' --exclude '.venv' --exclude '__pycache__' --exclude '.generated' \
  --exclude '.npm-cache' --exclude '.uv-cache' --exclude '*.log' --exclude 'target' \
  "$REPO_ROOT/" "$HOST:$REMOTE_BASE/"
remote "test -f '$REMOTE_BASE/release/prereqs.lock.json'" || {
  echo "ERROR: synced tree is missing release/prereqs.lock.json; remote build would omit managed prereq metadata." >&2
  exit 1
}
if [[ ! -f "$REPO_ROOT/infra.env" ]]; then
  echo "  WARN: $REPO_ROOT/infra.env not found — baked URLs will fall back to defaults." >&2
fi

# ── 2. Build in the Wine image on the runner (streams output) ────────────────
# NOTE: ssh joins multiple command args into ONE string and loses quoting, so we
# assemble the whole `docker run` as a single string and hand it to ssh as one
# argument. The inner build command is single-quoted so `&&` stays inside it.
log "Building on $HOST (Wine image: $BUILDER_IMAGE)"
VOLS="-v $REMOTE_BASE:/project -v cairnly-build-cache:/root/.cache"
for w in root apps/cli packages/runtime-bindings apps/desktop apps/vscode-extension; do
  if [[ "$w" == "root" ]]; then sub=""; else sub="/$w"; fi
  VOLS="$VOLS -v cairnly-build-nm-${w//\//-}:/project$sub/node_modules"
done
ENVS="-e CAIRNLY_IN_BUILD_CONTAINER=1 -e CAIRNLY_DESKTOP_PLATFORMS=$PLATFORMS -e RELEASE_SIGNING_REQUIRED=$SIGNING"
ENVS="$ENVS -e CAIRNLY_WIN_ARCH=$WIN_ARCH -e CAIRNLY_LINUX_ARCH=$LINUX_ARCH -e CAIRNLY_ALLOW_DEFAULT_RELEASE_ENV=1"
# Clean release/ inside the container (its files are root-owned, so the non-root
# SSH user can't remove them host-side): a prior build's artifacts would collide
# with normalizeDesktopReleaseArtifacts, which refuses to overwrite.
INNER="rm -rf apps/desktop/release && corepack enable && pnpm install --frozen-lockfile && node scripts/release-cli.mjs build-desktop --channel=$CHANNEL --platforms=$PLATFORMS"
remote "docker run --rm $VOLS -w /project $ENVS $BUILDER_IMAGE bash -lc '$INNER'"

# ── 3. Pull installers back (skip the huge *-unpacked dirs) ──────────────────
log "Pulling artifacts -> apps/desktop/release/"
mkdir -p "$REPO_ROOT/apps/desktop/release"
rsync -az -e "$RSH" \
  --include='*.exe' --include='*.exe.blockmap' \
  --include='*.AppImage' --include='*.deb' \
  --include='*.yml' --include='*.blockmap' \
  --exclude='*' \
  "$HOST:$REMOTE_BASE/apps/desktop/release/" \
  "$REPO_ROOT/apps/desktop/release/"

log "Done. Artifacts in apps/desktop/release/:"
ls -lh "$REPO_ROOT/apps/desktop/release/" | grep -iE '\.(exe|appimage|deb)$' || echo "  (no installers found — check the build output above)"
