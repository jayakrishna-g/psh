#!/usr/bin/env python3
"""Run test suites and compare failures against a stored per-branch baseline.

Several suites in this repo have PRE-EXISTING failures on master (the harness
suite alone has ~156). "Did my change break anything?" is therefore a failure
SET question, never a count question. This script runs a target suite,
captures its failed-test IDs, diffs them against a baseline captured on clean
master, and reports only the delta.

Usage:
    check_tests.py <target>... [--update-baseline] [-- <extra runner args>]

Targets:
    runtime    apps/runtime pytest (venv interpreter)
    desktop    apps/desktop node --test suites (cjs + mts)
    bindings   runtime-bindings node --test (tests/*/*.test.ts)
    all        runtime + desktop + bindings

Baselines live at .generated/test-baselines/<target>@<branch>.txt
(git-ignored). Workflow:
    1. On a clean tree at origin/master:  check_tests.py runtime --update-baseline
    2. Make your change.
    3. Re-run:                            check_tests.py runtime
       Exit 0 = no new failures (fixed ones are reported as info).
       Exit 1 = regressions, listed by test ID.
       Exit 2 = environment problem (preflight; e.g. the cairnly-sdk shadow copy —
                diagnosed and fix printed before any test runs).

Long runs: the full runtime suite takes minutes. Callers inside an agent
harness should run this via run_in_background, not a foreground execute.
"""

from __future__ import annotations

import argparse
import glob as globmod
import os
import re
import subprocess
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[3]  # .cairnly/skills/test-workflow/scripts -> repo root
DESKTOP_STACK = REPO_ROOT
BASELINE_DIR = DESKTOP_STACK / ".generated" / "test-baselines"

PREFLIGHT_FAILED_RC = 100  # internal sentinel, never a runner exit code we reuse

# node --test TAP reporter: "not ok 3 - test name"
TAP_NOT_OK = re.compile(r"^not ok \d+ - (.+?)\s*$")


def current_branch() -> str:
    try:
        out = subprocess.run(
            ["git", "branch", "--show-current"],
            cwd=REPO_ROOT, capture_output=True, text=True, timeout=10,
        )
        return out.stdout.strip() or "detached"
    except (OSError, subprocess.SubprocessError):
        return "unknown"


def runtime_venv_python() -> Path:
    return DESKTOP_STACK / "apps" / "runtime" / ".venv" / "bin" / "python3"


def preflight_runtime() -> str | None:
    """Return an error string if the runtime venv cannot be trusted.

    Known trap: cairnly-sdk is an editable path dependency on ../../packages/cairnly-sdk, but a
    stale plain copy in site-packages can shadow it after dependency churn.
    Symptom later: TypeError naming an SDK class at startup. Detect BEFORE
    burning minutes on a test run. uv sync does not fix it.
    """
    py = runtime_venv_python()
    if not py.exists():
        return (
            f"runtime venv missing: {py}\n"
            "  fix: cd apps/runtime && uv sync"
        )
    probe = subprocess.run(
        [str(py), "-c", "import cairnly_sdk; print(cairnly_sdk.__file__)"],
        cwd=DESKTOP_STACK / "apps" / "runtime", capture_output=True, text=True, timeout=60,
    )
    if probe.returncode != 0:
        return f"cairnly_sdk import failed in runtime venv:\n{probe.stderr.strip()[-500:]}"
    resolved = probe.stdout.strip()
    expected_root = str((REPO_ROOT / "sdk").resolve())
    if not resolved.startswith(expected_root):
        return (
            "cairnly_sdk SHADOW COPY detected — the venv resolves it from:\n"
            f"  {resolved}\n"
            f"but the editable install must resolve inside:\n  {expected_root}\n"
            "fix: remove the stale copy and its dist-info, e.g.\n"
            "  rm -rf apps/runtime/.venv/lib/python3.13/site-packages/cairnly_sdk \\\n"
            "         apps/runtime/.venv/lib/python3.13/site-packages/cairnly_sdk-*.dist-info\n"
            "(uv sync does NOT fix this.)"
        )
    return None


def _node_test_files(pkg_dir: Path, patterns: list[str]) -> list[str]:
    files: list[str] = []
    for pat in patterns:
        files.extend(sorted(globmod.glob(str(pkg_dir / pat))))
    return files


def _target_specs() -> dict[str, dict]:
    # `runner` = interpreter + flags; `scope` = default paths/files, REPLACED
    # wholesale by passthrough args (never appended — appending to a default
    # scope silently unions the sets and can drag in broken directories).
    return {
        "runtime": {
            "cwd": DESKTOP_STACK / "apps" / "runtime",
            "runner": [str(runtime_venv_python()), "-m", "pytest",
                       "-q", "--no-header", "--tb=no",
                       "--continue-on-collection-errors"],
            "scope": ["tests/"],
            "parser": "pytest",
            "preflight": preflight_runtime,
        },
        "desktop": {
            "cwd": DESKTOP_STACK / "apps" / "desktop",
            "runner": ["node", "--import", "tsx", "--test-reporter", "tap", "--test"],
            "scope": _node_test_files(DESKTOP_STACK / "apps" / "desktop",
                                      ["tests/*.test.cjs", "tests/*.test.mts"]),
            "parser": "tap",
        },
        "bindings": {
            "cwd": DESKTOP_STACK / "packages" / "runtime-bindings",
            "runner": ["node", "--import", "tsx", "--test-reporter", "tap", "--test"],
            "scope": _node_test_files(DESKTOP_STACK / "packages" / "runtime-bindings",
                                      ["tests/*/*.test.ts"]),
            "parser": "tap",
        },
    }


# pytest emits two different ERROR shapes, and conflating them hides failures:
#   ERROR tests/path.py                        -> collection error (file never ran)
#   ERROR tests/path.py::test_x - RuntimeError -> FIXTURE/setup/teardown error
# The second means a test did not pass, so it MUST count as a failure. Treating
# it as a mere collection warning let a suite with a broken fixture report
# "clean" and exit 0 — the worst possible outcome for a verification tool.
# A collection error names a FILE and nothing else. The negative lookahead for
# `::` is essential: without it a test-level error with no trailing " - message"
# (`ERROR tests/a.py::test_x`) also matched here, so it was reported as "this
# file never ran" instead of as a failure.
# `[^:\s]` (rather than `\S+?` + a lookahead) is what actually excludes `::`:
# a collection error names a FILE, so the id must contain no colon at all.
# One grammar for pytest summary lines instead of separate patterns that must
# agree. Format: `ERROR <id> [ - <description>]`, likewise FAILED. A test id (the
# `::` forms) is a FAILURE because a test did not pass; a bare file id is a
# COLLECTION error because the file never ran.
#
# Earlier split regexes handled only the reported case and dropped neighbours: a
# description after a bare file (`ERROR x.py - ImportError`), a parameterised id
# containing a space (`::test_x[a b]`), an id outside `tests/`, and a
# description-free test id were all silently swallowed. A verification tool
# dropping an error is the false-green failure this change exists to prevent.
# The id may contain SPACES inside parameter brackets (`::test_x[a b]`), so it
# cannot be `\S+`. `[^\n]*?` up to the optional " - description" is the only form
# that keeps parameterised ids intact; `\S+` truncated them and dropped the line.
PYTEST_SUMMARY_LINE = re.compile(
    r"^(ERROR|FAILED)\s+(?P<id>[^\n]*?)(?:\s+-\s+[^\n]*)?\s*$"
)


def classify_pytest_error(test_id: str) -> bool:
    """True when a pytest ERROR line refers to a TEST (a failure) not a file."""
    return "::" in test_id


def parse_failures(output: str, parser: str) -> tuple[set[str], set[str]]:
    """Return (failed_test_ids, collection_error_paths)."""
    failures: set[str] = set()
    errors: set[str] = set()
    for line in output.splitlines():
        if parser == "pytest":
            m = PYTEST_SUMMARY_LINE.match(line.strip())
            if m:
                outcome, test_id = m.group(1), m.group("id")
                if outcome == "FAILED" or classify_pytest_error(test_id):
                    # A failed test, or an ERROR naming a test (fixture/setup/
                    # teardown): either way a test did not pass.
                    failures.add(test_id)
                else:
                    # A bare file id: the file never ran.
                    errors.add(test_id)
        else:
            m = TAP_NOT_OK.match(line)
            if m:
                name = m.group(1).strip()
                if name and not name.startswith("#"):
                    failures.add(name)
    return failures, errors


def run_target(spec: dict, extra_args: list[str]) -> tuple[set[str], set[str], int, str]:
    """Returns (failures, collection_errors, rc, output_tail_on_crash)."""
    pre = spec.get("preflight")
    if pre is not None:
        err = pre()
        if err:
            return set(), set(), PREFLIGHT_FAILED_RC, err
    scope = extra_args if extra_args else list(spec["scope"])
    if not scope:
        return set(), set(), PREFLIGHT_FAILED_RC, "no test files matched for this target"
    cmd = list(spec["runner"]) + scope
    proc = subprocess.run(
        cmd, cwd=spec["cwd"], capture_output=True, text=True, env=dict(os.environ),
    )
    output = proc.stdout + "\n" + proc.stderr
    # pytest: 0=pass 1=test-failures are NORMAL for a baseline run; 2=interrupted
    # 3=internal 4=usage 5=no-tests-collected. node --test: 0/1 likewise.
    # Anything else = the RUNNER crashed: never report that as clean.
    if proc.returncode not in (0, 1):
        tail = "\n".join(output.strip().splitlines()[-15:])
        return set(), set(), proc.returncode, f"runner exited {proc.returncode}:\n{tail}"
    failures, errors = parse_failures(output, spec["parser"])
    return failures, errors, proc.returncode, output


def baseline_path(target: str, branch: str) -> Path:
    safe = re.sub(r"[^A-Za-z0-9._-]", "_", branch)
    return BASELINE_DIR / f"{target}@{safe}.txt"


def load_baseline(target: str, branch: str) -> set[str] | None:
    path = baseline_path(target, branch)
    if not path.exists():
        return None
    return {line.strip() for line in path.read_text().splitlines() if line.strip()}


def save_baseline(target: str, branch: str, failures: set[str]) -> Path:
    BASELINE_DIR.mkdir(parents=True, exist_ok=True)
    path = baseline_path(target, branch)
    path.write_text("\n".join(sorted(failures)) + ("\n" if failures else ""))
    return path


def main() -> int:
    # Split off runner passthrough args at the first bare `--` BEFORE argparse
    # sees argv: argparse's own `--` handling is position-dependent and would
    # swallow the separator inconsistently.
    argv = sys.argv[1:]
    if "--" in argv:
        idx = argv.index("--")
        cli_argv, extra_args = argv[:idx], argv[idx + 1:]
    else:
        cli_argv, extra_args = argv, []

    ap = argparse.ArgumentParser(description="Baseline-diff test runner (see module docstring)")
    ap.add_argument("targets", nargs="+",
                    help="runtime | desktop | bindings | all")
    ap.add_argument("--update-baseline", action="store_true",
                    help="store the current failure set as this branch's baseline")
    args = ap.parse_args(cli_argv)

    specs = _target_specs()
    targets: list[str] = []
    for t in args.targets:
        if t == "all":
            targets.extend(specs.keys())
        elif t in specs:
            targets.append(t)
        else:
            print(f"unknown target: {t} (choose from: {', '.join(specs)}, all)",
                  file=sys.stderr)
            return 2

    branch = current_branch()
    print(f"branch: {branch}")
    exit_code = 0

    for target in dict.fromkeys(targets):
        print(f"\n=== {target} ===", flush=True)
        failures, coll_errors, rc, output = run_target(specs[target], extra_args)

        if rc == PREFLIGHT_FAILED_RC:
            print(output.strip())
            print(f"{target}: PREFLIGHT FAILED (environment problem; tests not run)")
            exit_code = 2
            continue

        if rc not in (0, 1):
            # The runner itself crashed (interrupted / usage / internal error /
            # no tests collected). Reporting this as "clean" would be the worst
            # possible outcome of a verification tool.
            print(output.strip())
            print(f"{target}: RUNNER ERROR (exit {rc}); results NOT trustworthy")
            exit_code = 2
            continue

        if coll_errors:
            # Collection errors mean those files NEVER RAN, so the run cannot
            # prove they pass. They are reported AND raise the exit code: a
            # silently-printed warning previously left exit 0, so "these files
            # did not run" read as a clean result.
            print(f"  collection errors ({len(coll_errors)}) — these files did NOT run:")
            for e in sorted(coll_errors)[:5]:
                print(f"    ! {e}")
            print("  (known cause in this repo: duplicate test module basenames"
                  " across directories without __init__.py;)")
            exit_code = max(exit_code, 2)

        if args.update_baseline:
            path = save_baseline(target, branch, failures)
            print(f"{target}: {len(failures)} failing test(s) stored as baseline -> {path}")
            continue

        baseline = load_baseline(target, branch)
        if baseline is None:
            print(f"{target}: {len(failures)} failing test(s); NO BASELINE for this branch.")
            print("  Capture one on a clean tree at origin/master:")
            print(f"    check_tests.py {target} --update-baseline")
            if failures:
                exit_code = max(exit_code, 1)
            continue

        new = sorted(failures - baseline)
        fixed = sorted(baseline - failures)
        same = len(failures & baseline)
        print(f"{target}: {len(failures)} failing | baseline {len(baseline)} | "
              f"unchanged {same} | NEW {len(new)} | fixed {len(fixed)}")
        if new:
            print(f"  REGRESSIONS ({len(new)}):")
            for t in new[:40]:
                print(f"    + {t}")
            if len(new) > 40:
                print(f"    … and {len(new) - 40} more")
            exit_code = max(exit_code, 1)
        if fixed:
            print(f"  fixed vs baseline ({len(fixed)}):")
            for t in fixed[:10]:
                print(f"    - {t}")
        if not new:
            print(f"  {target}: no new failures vs baseline ✓")

    print()
    if exit_code == 0:
        print("RESULT: clean — no new failures on any target")
    elif exit_code == 1:
        print("RESULT: REGRESSIONS — new failures listed above")
    else:
        print("RESULT: environment/runner problem — tests did not run correctly; see above")
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
