# Cairnly desktop monorepo Makefile.
#
# Build, lint, typecheck and test run through Turborepo (`pnpm turbo run ...`,
# see package.json). This Makefile is intentionally thin: it keeps the release
# helpers (the policy lives in scripts/release-cli.mjs so local builds and CI
# run the same commands) and the named CI test subsets of
# scripts/run-ci-tests.mjs.

VERSION             := $(shell cat VERSION 2>/dev/null | tr -d '[:space:]')
ARTIFACTS_DIR       := artifacts
DESKTOP_RELEASE_DIR := apps/desktop/release
EVIDENCE_ROOT 		?= evidence

.PHONY: help all build typecheck ci-typecheck test-runtime-auth test-runtime-chat-admission test-runtime-shell test-runtime-startup test-http test-chat-share test-harness-sglang test-artifacts test-ssh test-http-native verify bump version-stable version-beta version-hotfix status clean clean-generated tag notes isolation-check check-version reject-legacy-version ensure-deps runtime-binary-toolchain

help:
	@echo "Cairnly desktop monorepo Makefile"
	@echo ""
	@echo "Versioning:"
	@echo "  make bump                            # alias for version-stable"
	@echo "  make version-stable                  # apply scheduled stable version"
	@echo "  make version-beta                    # apply next release-day YY.MDD.0-beta.N version"
	@echo "  make version-hotfix                  # apply today's urgent stable version"
	@echo ""
	@echo "Cycle helpers (delegate to scripts/release-cli.mjs):"
	@echo "  make status                          # next-release dry-run + working-tree health"
	@echo "  make clean-generated                 # wipe gitignored variant.json + .generated/"
	@echo "  make tag                             # git tag v<VERSION> (use TAG_PUSH=1 to push)"
	@echo "  make notes                           # generate Markdown release notes"
	@echo "  make isolation-check CHANNEL=stable  # fail-closed channel isolation gate"
	@echo ""
	@echo "Build:"
	@echo "  make runtime-binary-toolchain        # install rustup targets + zig + cargo-zigbuild"
	@echo "  make build                           # build all release artifacts"
	@echo "  make typecheck                       # tsc --noEmit over runtime-bindings (src and tests), cli, vscode-extension; ty and ruff over runtime"
	@echo "  make test-runtime-auth               # test Runtime login/restart and Desktop renderer authentication"
	@echo "  make test-runtime-chat-admission     # test parallel chats, slow tools, stop/retry and the turn gate"
	@echo "  make test-runtime-shell              # test agent shell environment isolation and Windows spawn contracts"
	@echo "  make test-runtime-startup            # test slow startup, observation, cancellation and retry"
	@echo "  make test-harness-sglang             # test the agentic harness under SGLang fault injection (PowerShell)"
	@echo "  make ci-test-win                     # CI: run Runtime tests on a native Windows SSH worker"
	@echo "  make verify                          # verify local artifacts"
	@echo "  make clean                           # remove build outputs"
	@echo ""
	@echo "Current state:"
	@echo "  VERSION          = $(VERSION)"
	@echo "  CHANNEL          = latest"

all: help

check-version:
	@if [ -z "$(VERSION)" ]; then \
	  echo "ERROR: ./VERSION is empty or missing. Run \`make version-stable\` to set it." >&2; \
	  exit 1; \
	fi

# Pre-commit-style guard: the legacy `make bump v=x.y.z` form is gone.
# Versions are now derived from the calendar + channel + current VERSION.
# A runbook or muscle-memory invocation that passes `v=...` should fail
# loudly instead of silently producing today's stable version.
reject-legacy-version:
	@if [ -n "$(v)" ]; then \
	  echo "ERROR: explicit versions are no longer supported." >&2; \
	  echo "       Use \`make version-stable\`, \`make version-beta\`, or \`make version-hotfix\` instead." >&2; \
	  exit 1; \
	fi

bump: reject-legacy-version
	@node scripts/release-cli.mjs version --channel=stable --apply

version-stable: reject-legacy-version
	@node scripts/release-cli.mjs version --channel=stable --apply

version-beta: reject-legacy-version
	@node scripts/release-cli.mjs version --channel=beta --apply

version-hotfix: reject-legacy-version
	@node scripts/release-cli.mjs version --channel=stable --hotfix --apply

status:
	@node scripts/release-cli.mjs status $(if $(CHANNEL),--channel=$(CHANNEL),)

clean-generated:
	@node scripts/release-cli.mjs clean-generated

tag:
	@node scripts/release-cli.mjs tag $(if $(filter 1,$(TAG_PUSH)),--push,) $(if $(REMOTE),--remote=$(REMOTE),)

notes:
	@node scripts/release-cli.mjs notes $(if $(SINCE),--since=$(SINCE),) $(if $(OUT),--out=$(OUT),)

isolation-check:
	@node scripts/release-cli.mjs isolation-check $(if $(CHANNEL),--channel=$(CHANNEL),)

ensure-deps:
	@if [ ! -d node_modules ]; then \
	  echo "==> installing workspace deps"; \
	  pnpm install --frozen-lockfile || exit 1; \
	fi

RUNTIME_BINARY_TARGETS := aarch64-apple-darwin x86_64-apple-darwin x86_64-unknown-linux-gnu aarch64-unknown-linux-gnu x86_64-pc-windows-gnu aarch64-pc-windows-gnullvm

runtime-binary-toolchain:
	@echo "==> PyApp launcher cross toolchain (single-host, no Docker)"
	@command -v rustup >/dev/null 2>&1 || { echo "rustup missing — install from https://rustup.rs"; exit 1; }
	@command -v zig >/dev/null 2>&1 || { echo "zig missing — 'brew install zig' (or https://ziglang.org)"; exit 1; }
	@command -v cargo-zigbuild >/dev/null 2>&1 || cargo install cargo-zigbuild
	@for t in $(RUNTIME_BINARY_TARGETS); do rustup target add $$t || exit 1; done
	@echo "==> toolchain ready (full matrix requires a macOS host for Apple targets)"

build: check-version ensure-deps
	@pnpm run release:build

# `tsc --noEmit` over the TypeScript packages CI type-checks, and ty and ruff
# over the Runtime's Python (the typecheck:* suites of scripts/run-ci-tests.mjs).
# The others import runtime-bindings' built declarations, so it is built first.
typecheck:
	@pnpm --filter cairnly-runtime-bindings run build
	@node scripts/run-ci-tests.mjs --only=typecheck

# CI's typecheck task: the same suites on a fresh
# checkout, installing the npm trees and building the workspaces first.
ci-typecheck:
	@node scripts/run-ci-tests.mjs --setup --only=typecheck

# The CI suites are defined once, with their setup, in
# scripts/run-ci-tests.mjs (`make test` runs them all); the test-* targets
# below run subsets.
# This one also installs the npm tree and builds the workspaces first, as a
# full CI run does.
test-runtime-auth:
	@node scripts/run-ci-tests.mjs --setup --only=runtime-auth

test-runtime-chat-admission:
	@node scripts/run-ci-tests.mjs --only=runtime-chat-admission

test-runtime-shell:
	@node scripts/run-ci-tests.mjs --only=runtime-shell

# The Runtime groups alone; the native Windows worker runs the same runner.
test-runtime-startup:
	@LOAD_INFRA_ENV=0 uv run --project apps/runtime --frozen node scripts/run-runtime-tests.mjs

# Agentic-harness fault injection against a scripted SGLang-shaped endpoint.
# PowerShell drives the Runtime's own model/retry/egress code; no GPU, model
# weights, or running server. Kept out of the default root gate so unrelated
# changes do not pay for it; see tests/harness-sglang/README.md.
test-harness-sglang:
	@powershell -NoProfile -ExecutionPolicy Bypass -File tests/harness-sglang/Invoke-HarnessTests.ps1

# Keep the default HTTP gate independent of Electron's native CI prerequisites.
test-http:
	@node scripts/run-ci-tests.mjs --only=http

# MR Hub's renderer logic: pure TypeScript over the shapes the runtime returns,
# so it needs neither Electron nor a network. These tests existed but no target
# ran them, which is how the Build tab shipped reading the wrong half of a
# Harness response without anything going red.
test-mr-hub:
	@node scripts/run-ci-tests.mjs --only=mr-hub:desktop

# Chat sharing: the runtime's transcript/upload path and the Desktop Share control.
test-chat-share:
	@node scripts/run-ci-tests.mjs --only=chat-share

# Artifacts: the runtime's store, agent tools (including view_artifact, the
# reviewer subagent and image fetching), share routes, the page builders and
# the Desktop Artifacts page, panel and render service.
test-artifacts:
	@node scripts/run-ci-tests.mjs --only=artifacts:runtime,artifacts:bindings,artifacts:desktop

# Live host coverage stays opt-in; the default gate can run offline.
test-ssh:
	@node scripts/run-ci-tests.mjs --only=ssh:desktop

.PHONY: test-ssh-live
test-ssh-live:
	@cd apps/desktop && CAIRNLY_RUN_SSH_LIVE=1 node --import tsx --test --test-reporter=spec tests/ssh-terminal-session-live.test.mts

# Opt-in only until native Linux prerequisites are provisioned in a follow-up.
test-http-native:
	@node scripts/run-http-native-tests.mjs

.PHONY: ci-test-win
ci-test-win:
	@node scripts/ci-test-windows.mjs


verify: check-version
	@pnpm run release:verify

clean:
	@echo "==> cleaning build outputs"
	rm -rf $(ARTIFACTS_DIR) $(DESKTOP_RELEASE_DIR) apps/desktop/dist apps/desktop/out
	@echo "  done."

.PHONY: test-runtime-request-recovery
test-runtime-request-recovery:
	@node scripts/run-ci-tests.mjs --only=runtime-request-recovery

.PHONY: test-proxy-runtime-errors
test-proxy-runtime-errors:
	@node scripts/run-ci-tests.mjs --only=proxy-runtime-errors

.PHONY: test
test:
	@node scripts/run-ci-tests.mjs
