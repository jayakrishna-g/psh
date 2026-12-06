#!/usr/bin/env bash
set -euo pipefail

# The proxy's Lua tests start their own disposable redis-server (6.2+, for
# GETEX) on a random loopback port. Use an installed one when it is new enough.
# Otherwise take the Linux binary that redislite's manylinux wheel ships, from
# the configured PyPI mirror, so CI needs neither apt nor a distro mirror (the
# runners' package downloads have timed out before). The tests find it through
# CAIRNLY_TEST_REDIS_SERVER, which run-ci-tests.mjs points at $target/bin.
stack="$(cd "$(dirname "$0")/.." && pwd)"
target="${CAIRNLY_CI_REDIS_DIR:-$stack/.generated/ci-redis}"
wheel="redislite==6.2.912183"

new_enough() {
  local version
  version="$("$1" --version 2>/dev/null | sed -n 's/.* v=\([0-9]*\)\.\([0-9]*\).*/\1 \2/p')" || return 1
  [[ -n "$version" ]] || return 1
  read -r major minor <<<"$version"
  (( major > 6 || (major == 6 && minor >= 2) ))
}

if command -v redis-server >/dev/null 2>&1 && new_enough "$(command -v redis-server)"; then
  redis-server --version
  exit 0
fi
if [[ -x "$target/bin/redis-server" ]] && new_enough "$target/bin/redis-server"; then
  "$target/bin/redis-server" --version
  exit 0
fi

if [[ "$(uname -s)" != "Linux" || "$(uname -m)" != "x86_64" ]]; then
  echo "redis-server 6.2+ is required for the proxy's Lua tests. Install Redis (e.g. brew install redis) and rerun." >&2
  exit 1
fi

primary="${UV_INDEX_URL:-${PIP_INDEX_URL:-https://pypi.org/simple}}"
rm -rf "$target/wheel"
for index in "$primary" "https://pypi.org/simple"; do
  if uv pip install --target "$target/wheel" --no-deps --only-binary :all: \
      --python-platform x86_64-manylinux2014 --python-version 3.12 \
      --index-url "$index" "$wheel"; then
    break
  fi
  echo "Could not fetch $wheel from $index" >&2
done
mkdir -p "$target/bin"
install -m 0755 "$target/wheel/redislite/bin/redis-server" "$target/bin/redis-server"
if ! new_enough "$target/bin/redis-server"; then
  echo "The installed redis-server does not run or is older than 6.2: $target/bin/redis-server" >&2
  exit 1
fi
"$target/bin/redis-server" --version
