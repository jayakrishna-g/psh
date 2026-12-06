#!/usr/bin/env bash
# Build and INSTALL a dev-channel package of THIS branch on this machine.
#
# Why a branch-specific dev variant: the stock variant.dev.json identity
# (appId com.cairnly.dev, dataDir cairnly-dev, appName "Cairnly Dev") is shared by every
# worktree, so installing it would collide with any other dev build. This
# script suffixes the identity with a slug derived from the branch, giving the
# test build its own app, data dir, and runtime command.
#
# Usage: build-install-dev.sh [--slug SLUG] [--mac|--win|--linux]
#                             [--no-install] [--install-dir DIR] [--no-runtime-build]
#   The branch runtime binary (pyapp) IS required: a packaged app sets
#   packagedRuntimeRequired, so without runtime-bin/<platform>-<arch>/<command>
#   the installed app cannot start ("Packaged runtime binary is missing").
#   The script therefore builds it when absent (the slow step, ~minutes).
#   --no-runtime-build   skip that; fail fast if runtime-bin/ is absent.
#   --no-install         build only; print the artifact paths.
#   --install-dir        where to install (default: platform-specific, see below).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
DESKTOP_STACK="$REPO_ROOT"
GEN_DIR="$DESKTOP_STACK/.generated"

FULL=0
SKIP_RUNTIME_BUILD=0
SLUG=""
PLATFORM=""
DO_INSTALL=1
INSTALL_DIR=""

while [ $# -gt 0 ]; do
  case "$1" in
    --full) FULL=1 ;;
    --no-runtime-build) SKIP_RUNTIME_BUILD=1 ;;
    --no-install) DO_INSTALL=0 ;;
    --slug) shift; SLUG="${1:?--slug needs a value}" ;;
    --install-dir) shift; INSTALL_DIR="${1:?--install-dir needs a value}" ;;
    --mac|--win|--linux) PLATFORM="${1#--}" ;;
    -h|--help)
      sed -n '2,16p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

[ -n "$PLATFORM" ] || {
  case "$(uname -s)" in
    Darwin) PLATFORM=mac ;;
    Linux)  PLATFORM=linux ;;
    *)      PLATFORM=win ;;
  esac
}

BRANCH="$(git -C "$REPO_ROOT" branch --show-current 2>/dev/null || echo detached)"
if [ -z "$SLUG" ]; then
  # Branch names carry slashes and dots; appId/dataDir need a flat slug.
  SLUG="$(printf '%s' "$BRANCH" | tr 'A-Z/.' 'a-z--_' | tr -cd 'a-z0-9_-' | cut -c1-24)"
  SLUG="${SLUG:-local}"
fi

VARIANT_FILE="$GEN_DIR/variant.dev-$SLUG.json"
TEMPLATE="$DESKTOP_STACK/variant.dev.json"
[ -f "$TEMPLATE" ] || { echo "ERROR: template missing: $TEMPLATE" >&2; exit 1; }
# The exact Electron pin hoists the package to node_modules.
[ -d "$DESKTOP_STACK/apps/desktop/node_modules/electron" ] || [ -d "$DESKTOP_STACK/node_modules/electron" ] || {
  echo "ERROR: dependencies not installed. Run: ppnpm install" >&2
  exit 1
}

mkdir -p "$GEN_DIR"
if [ ! -f "$VARIANT_FILE" ]; then
  CAIRNLY_SLUG="$SLUG" CAIRNLY_TMPL="$TEMPLATE" CAIRNLY_DEST="$VARIANT_FILE" python3 - <<'PY'
import json, os
slug = os.environ["CAIRNLY_SLUG"]
with open(os.environ["CAIRNLY_TMPL"], encoding="utf-8") as fh:
    v = json.load(fh)
v["appName"] = "{} {}".format(v["appName"], slug)
v["appId"] = "{}.{}".format(v["appId"], slug)
v["dataDir"] = "{}-{}".format(v["dataDir"], slug)
v["runtimeCommand"] = "{}-{}".format(v["runtimeCommand"], slug)
v["cliCommand"] = "{}-{}".format(v["cliCommand"], slug)
with open(os.environ["CAIRNLY_DEST"], "w", encoding="utf-8") as fh:
    json.dump(v, fh, indent=2)
    fh.write("\n")
PY
  echo "Generated branch variant: $VARIANT_FILE"
fi
cat "$VARIANT_FILE"
APP_NAME="$(python3 -c "import json;print(json.load(open('$VARIANT_FILE'))['appName'])")"

# The packaged app resolves its identity from a bundled variant.json (see
# runtime-bindings/src/node-runtime/variant.ts — the bundled file is checked
# BEFORE any env var, so an ambient CAIRNLY_VARIANT cannot override the channel
# baked into a build). `release-cli generate` writes these from
# variant.{prod,beta}.json, but it only accepts stable|beta — there is no dev
# channel — so a dev build must write them itself or the app would resolve the
# prod fallback identity and collide with the developer's real install.
#
# They are gitignored, and removed again on exit: a stale sibling would shadow
# later dev runs, because the bundled-file path wins over CAIRNLY_VARIANT_FILE.
VARIANT_SIBLINGS=(
  "$DESKTOP_STACK/apps/cli/variant.json"
  "$DESKTOP_STACK/packages/runtime-bindings/variant.json"
  "$DESKTOP_STACK/apps/vscode-extension/variant.json"
  "$DESKTOP_STACK/apps/runtime/local_runtime/variant.json"
)
# Every sibling is overwritten with the branch variant, so a pre-existing file
# must be RESTORED on exit, not merely deleted. Previously only files that did
# not exist beforehand were cleaned up, so a checkout that already had variant
# files kept the dev identity after the build — and kept it even if the build
# FAILED, leaving those paths permanently altered.
CREATED_SIBLINGS=()
BACKED_UP_SIBLINGS=()
cleanup_siblings() {
  local f pair
  for f in "${CREATED_SIBLINGS[@]+"${CREATED_SIBLINGS[@]}"}"; do
    rm -f "$f"
  done
  for pair in "${BACKED_UP_SIBLINGS[@]+"${BACKED_UP_SIBLINGS[@]}"}"; do
    # pair = "<backup path>|<original path>"
    cp "${pair%%|*}" "${pair##*|}"
    rm -f "${pair%%|*}"
  done
}
trap cleanup_siblings EXIT

VARIANT_BACKUP_DIR="$(mktemp -d)"
for target in "${VARIANT_SIBLINGS[@]}"; do
  mkdir -p "$(dirname "$target")"
  if [ -e "$target" ]; then
    backup="$VARIANT_BACKUP_DIR/$(basename "$target").orig"
    cp "$target" "$backup"
    BACKED_UP_SIBLINGS+=("$backup|$target")
  else
    CREATED_SIBLINGS+=("$target")
  fi
  cp "$VARIANT_FILE" "$target"
done

# Unsigned local build: no signing identity, no notarization, no force-signing.
export RELEASE_SIGNING_REQUIRED=0
export CSC_IDENTITY_AUTO_DISCOVERY=false
export CAIRNLY_VARIANT_FILE="$VARIANT_FILE"
export CAIRNLY_VARIANT=dev
export ELECTRON_UPDATE_CHANNEL=latest

# Block every publish path so a dev build can never be uploaded anywhere.
# electron-builder.config.cjs reads these from infra.env (applyEnvFile skips
# only keys already set), so setting them to empty here is what keeps
# resolvePublishConfig() returning null — no release publisher is configured, hence --publish=never is honest for this build.
#
# NOTE: this does NOT remove the updater feed. `writeMarketplaceUpdateConfig`
# in afterPack() writes Contents/Resources/app-update.yml unconditionally,
# pointing at the *stable* track (a dev build has no update channel of its
# own). The app therefore still knows a stable feed exists — see the "Update
# feed" section of SKILL.md. Do not claim the build has no feed.
export CAIRNLY_DESKTOP_DISABLE_OSS=1
export GITLAB_HOST=
export GITLAB_PROJECT_ID=
export CAIRNLY_DESKTOP_CI_ARTIFACT_URL=

# The runtime binary is REQUIRED for a packaged app: workspace-manager.ts passes
# packagedRuntimeRequired: app.isPackaged, so at startup the app looks for
# runtime-bin/<platform>-<arch>/<runtimeCommand> (+ manifest.json, written by
# `pppnpm run build:runtime-binary`) and fails with "Packaged runtime binary is
# missing ... Reinstall Cairnly Desktop" if it is absent. There is no
# "download a runtime at first launch" path for a packaged build, so this is not
# optional. copyHostRuntimeBinary() only throws at build time when
# CAIRNLY_DESKTOP_REQUIRE_RUNTIME_BIN=1 (CI sets it); locally a missing manifest
# silently skips bundling and produces an app that cannot start — hence the
# explicit check here rather than trusting the packager.
RUNTIME_BIN_DIR="$DESKTOP_STACK/packages/runtime-bindings/runtime-bin"
if [ -f "$RUNTIME_BIN_DIR/manifest.json" ] && [ "${CAIRNLY_REUSE_RUNTIME_BIN:-0}" != "1" ]; then
  # A leftover manifest from an earlier build would otherwise be reused silently,
  # so "build this branch" could package a STALE runtime. Reuse is now opt-in.
  echo "==> Rebuilding runtime binary (found a previous $RUNTIME_BIN_DIR/manifest.json;"
  echo "    set CAIRNLY_REUSE_RUNTIME_BIN=1 to reuse it instead)"
  rm -rf "$RUNTIME_BIN_DIR"
fi
if [ ! -f "$RUNTIME_BIN_DIR/manifest.json" ]; then
  if [ "$SKIP_RUNTIME_BUILD" = "1" ]; then
    echo "ERROR: $RUNTIME_BIN_DIR/manifest.json is missing and --no-runtime-build was given." >&2
    echo "       A packaged app requires the bundled runtime binary; drop --no-runtime-build." >&2
    exit 1
  fi
  echo
  echo "==> Building branch runtime binary (pyapp) — required, and the slow step..."
  # Two steps, matching CI (scripts/ci-desktop-artifacts.mjs): build-runtime-pyapp
  # errors with "A cairnly-local-runtime project wheel is required. Run build:runtime
  # first" when no wheel is present, and `build:runtime-binary` alone does not
  # build one.
  echo "    [1/2] runtime wheel (uv build --wheel)"
  ( cd "$DESKTOP_STACK" && ppnpm run build:runtime )
  echo "    [2/2] pyapp launcher + runtime-bin staging"
  ( cd "$DESKTOP_STACK" && pppnpm run build:runtime-binary )
fi
[ -f "$RUNTIME_BIN_DIR/manifest.json" ] || {
  echo "ERROR: runtime binary build did not produce $RUNTIME_BIN_DIR/manifest.json" >&2
  echo "       If the build printed NO output at all, the entrypoint guard in" >&2
  echo "       scripts/build-runtime-pyapp.mjs did not match (it" >&2
  echo "       compared import.meta.url against a raw file:// concat, which breaks" >&2
  echo "       when the worktree path contains spaces). Fix: use pathToFileURL." >&2
  exit 1
}

echo
echo "==> Packaging (unsigned, un-notarized, variant $SLUG, platform $PLATFORM)..."
# package:{mac,win,linux} live in the desktop workspace's package.json, not the
# stack root — --workspace=desktop runs them with cwd=apps/desktop.
#
# The -c overrides are load-bearing: electron-builder.config.cjs fills missing
# env from infra.env (applyEnvFile skips only pre-set vars), which supplies
# APPLE_API_* credentials — and electron-builder auto-notarizes whenever those
# are present, failing on unsigned binaries. SKIP_NOTARIZE is not consulted by
# the config at all. identity=null keeps signing explicitly off even if an
# identity exists in the keychain.
BUILD_ARGS=(--publish=never)
if [ "$PLATFORM" = "mac" ]; then
  BUILD_ARGS+=(-c.mac.notarize=false -c.mac.identity=null)
fi
# Restrict packaging to a single architecture. electron-builder's defaults are
# multi-arch (mac arm64+x64, linux x64+arm64), and afterPack() needs a runtime
# binary for EVERY arch it packs — otherwise:
#   "runtime-bin manifest has no entry for darwin-x64; cannot bundle runtime binary"
# A local build only stages the host arch's pyapp (the other arch cross-compiles
# through zig), so without this the package fails. Set CAIRNLY_<PLATFORM>_ARCH
# yourself for a multi-arch build after staging the other binary.
case "$PLATFORM" in
  mac)   ARCH_VAR=CAIRNLY_MAC_ARCH ;;
  win)   ARCH_VAR=CAIRNLY_WIN_ARCH ;;
  linux) ARCH_VAR=CAIRNLY_LINUX_ARCH ;;
esac
if [ -z "${!ARCH_VAR:-}" ]; then
  if [ "$PLATFORM" = "win" ]; then
    # Windows ARM64 is intentionally not built (electron-builder.config.cjs).
    HOST_ARCH=x64
  else
    case "$(uname -m)" in
      arm64|aarch64) HOST_ARCH=arm64 ;;
      *)             HOST_ARCH=x64 ;;
    esac
  fi
  export "$ARCH_VAR=$HOST_ARCH"
  echo "    (packaging $PLATFORM/$HOST_ARCH only — set $ARCH_VAR to widen)"
fi

# Quoted "${arr[@]}" on an empty array breaks bash 3.2 under set -u; ${arr[@]+"${arr[@]}"} expands to nothing safely.
( cd "$DESKTOP_STACK" && pnpm --filter cairnly-desktop-client run "package:$PLATFORM" -- ${BUILD_ARGS[@]+"${BUILD_ARGS[@]}"} )

RELEASE_DIR="$DESKTOP_STACK/apps/desktop/release"

echo
echo "============================================================"
echo "BUILD COMPLETE — artifacts in apps/desktop/release/"
ls -lh "$RELEASE_DIR" 2>/dev/null | grep -iE "\.dmg|\.zip|\.exe|\.AppImage|\.deb" || true

if [ "$DO_INSTALL" != "1" ]; then
  echo
  echo "Install skipped (--no-install)."
  exit 0
fi

# ---------------------------------------------------------------- install ----
echo
echo "==> Installing..."

install_mac() {
  local src
  # electron-builder leaves the unpacked .app next to the installers; prefer the
  # host-arch copy when both mac/ and mac-arm64/ exist.
  # Only pass directories that EXIST: `find` exits non-zero on a missing path,
  # and under `set -euo pipefail` that abort the install even when the other
  # directory holds the app. Build the argument list first, then search.
  local dirs=()
  local host_dir="$RELEASE_DIR/mac-$([ "$(uname -m)" = "arm64" ] && echo arm64 || echo x64)"
  for d in "$host_dir" "$RELEASE_DIR/mac"; do
    [ -d "$d" ] && dirs+=("$d")
  done
  src=""
  if [ ${#dirs[@]} -gt 0 ]; then
    src="$(find "${dirs[@]}" -maxdepth 1 -name "$APP_NAME.app" -type d 2>/dev/null | head -1)"
  fi
  [ -n "$src" ] || { echo "ERROR: $APP_NAME.app not found under $RELEASE_DIR" >&2; return 1; }

  [ -n "$INSTALL_DIR" ] || INSTALL_DIR="/Applications"
  mkdir -p "$INSTALL_DIR"
  rm -rf "$INSTALL_DIR/$APP_NAME.app"
  cp -R "$src" "$INSTALL_DIR/"
  xattr -dr com.apple.quarantine "$INSTALL_DIR/$APP_NAME.app" 2>/dev/null || true

  echo "  installed: $INSTALL_DIR/$APP_NAME.app"
  # Confirm the identity actually baked into the bundle matches the dev variant
  # we generated — this is the check that catches the prod-fallback collision.
  local plist="$INSTALL_DIR/$APP_NAME.app/Contents/Info.plist"
  if [ -f "$plist" ]; then
    echo "    CFBundleName:       $(/usr/libexec/PlistBuddy -c 'Print :CFBundleName' "$plist" 2>/dev/null || echo '?')"
    echo "    CFBundleIdentifier: $(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$plist" 2>/dev/null || echo '?')"
    echo "    (expected appId:    $(python3 -c "import json;print(json.load(open('$VARIANT_FILE'))['appId']+'.desktop')"))"
  fi
}

install_win() {
  local setup
  setup="$(find "$RELEASE_DIR" -maxdepth 1 -name "*Setup*.exe" 2>/dev/null | head -1)"
  [ -n "$setup" ] || { echo "ERROR: NSIS installer not found under $RELEASE_DIR" >&2; return 1; }
  if [ -n "$INSTALL_DIR" ]; then
    # NSIS: /D must be last and unquoted.
    # shellcheck disable=SC2086
    "$setup" /S /D=$INSTALL_DIR
    echo "  installed (silent): $INSTALL_DIR"
  else
    "$setup" /S
    echo "  installed (silent): default location"
  fi
}

install_linux() {
  local appimage deb
  appimage="$(find "$RELEASE_DIR" -maxdepth 1 -name "*.AppImage" 2>/dev/null | head -1)"
  if [ -n "$appimage" ]; then
    [ -n "$INSTALL_DIR" ] || INSTALL_DIR="$HOME/Applications"
    mkdir -p "$INSTALL_DIR"
    install -m 0755 "$appimage" "$INSTALL_DIR/$APP_NAME.AppImage"
    echo "  installed: $INSTALL_DIR/$APP_NAME.AppImage"
    return 0
  fi
  deb="$(find "$RELEASE_DIR" -maxdepth 1 -name "*.deb" 2>/dev/null | head -1)"
  if [ -n "$deb" ]; then
    echo "  .deb built (install with: sudo dpkg -i \"$deb\")" >&2
    echo "  no AppImage found; installing .deb requires root, so it was skipped." >&2
    return 1
  fi
  echo "ERROR: no .AppImage or .deb found under $RELEASE_DIR" >&2
  return 1
}

case "$PLATFORM" in
  mac)   install_mac ;;
  win)   install_win ;;
  linux) install_linux ;;
esac

cat <<EOF

Ready — "$APP_NAME" is a separate identity from your real installs.
Its data lives OUTSIDE the repo, scoped by the branch slug:
  runtime data : ~/.cairnly-dev-$SLUG/
  Electron app : <OS appData>/$APP_NAME/   (e.g. ~/Library/Application Support/$APP_NAME on macOS)

First launch:
  - macOS: the build is unsigned (ad-hoc), so RIGHT-CLICK the app -> Open -> Open.
  - Runtime install progress on first launch (managed mode downloads prereqs).
    Without --full it fetches the published runtime; with --full it uses this
    branch's embedded runtime binary.
  - DISMISS any update prompt. A dev build carries no channel of its own, so
    the package's app-update.yml points at the STABLE track, and this build's
    version is below published stable — accepting would replace the test build
    with the released Cairnly. Nothing installs unless you accept.

Uninstall:
EOF
case "$PLATFORM" in
  mac)
    echo "  rm -rf \"${INSTALL_DIR:-/Applications}/$APP_NAME.app\""
    echo "  rm -rf \"$HOME/Library/Application Support/$APP_NAME\""
    ;;
  win)
    echo "  Uninstall via Settings > Apps, or the installer's uninstaller"
    echo "  (data: %APPDATA%\\\\$APP_NAME)"
    ;;
  linux)
    echo "  rm -f \"${INSTALL_DIR:-$HOME/Applications}/$APP_NAME.AppImage\""
    echo "  rm -rf \"\${XDG_CONFIG_HOME:-$HOME/.config}/$APP_NAME\""
    ;;
esac
echo "  rm -rf \"$HOME/.cairnly-dev-$SLUG\""
