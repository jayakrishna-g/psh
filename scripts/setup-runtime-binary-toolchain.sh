#!/usr/bin/env bash
# Install the cross-compilation toolchain the PyApp runtime launcher needs
# (rustup targets, zig and cargo-zigbuild). Building the full target matrix
# needs a macOS host for the Apple targets.
set -euo pipefail

TARGETS=(
  aarch64-apple-darwin
  x86_64-apple-darwin
  x86_64-unknown-linux-gnu
  aarch64-unknown-linux-gnu
  x86_64-pc-windows-gnu
  aarch64-pc-windows-gnullvm
)

command -v rustup >/dev/null 2>&1 || { echo "rustup missing: install it from https://rustup.rs" >&2; exit 1; }
command -v zig >/dev/null 2>&1 || { echo "zig missing: 'brew install zig' (or https://ziglang.org)" >&2; exit 1; }
command -v cargo-zigbuild >/dev/null 2>&1 || cargo install cargo-zigbuild
for target in "${TARGETS[@]}"; do rustup target add "$target"; done
echo "==> PyApp launcher toolchain ready"
