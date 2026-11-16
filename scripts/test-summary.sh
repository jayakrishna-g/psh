#!/usr/bin/env sh
# Print what failed, at the end of `make test`.
#
# Reading a CI log means scrolling backwards for the first non-zero exit: the
# tail is always the *last* suite, which is usually green, and `make: *** Error
# 2` is only the `exit $status` at the bottom of the target. The suites keep
# going on failure on purpose — one run should report everything broken — so
# nothing ever named what broke.
#
# This reports; it does not decide. The Makefile calls it with `|| true` and
# exits with the status the suites produced, exactly as before. Nothing here
# can turn a green run red: an earlier version of this reorganised the recipe
# itself and failed CI three times for reasons I could not read back out of a
# finished Harness task, which is the whole problem this is meant to solve.
#
# POSIX sh, no arrays, no `set -u`: it runs wherever the recipe runs.

BAR="=================================================="
REPORTS="artifacts/test-results"

[ -d "$REPORTS" ] || exit 0

# Everything comes from the JUnit reports the suites already write. The Makefile
# deliberately keeps its own lines untouched -- the runner's invariant tests
# assert on the literal `|| status=` in each of them, and rewriting those to
# record suite names is what broke CI the first time round.
tests=$(
      TRACE_LINES="${TRACE_LINES:-40}" TRACE_TESTS="${TRACE_TESTS:-10}" \
      python3 - "$REPORTS" <<'PY' 2>/dev/null
import os, sys, pathlib, xml.etree.ElementTree as ET

max_lines = int(os.environ["TRACE_LINES"])
max_tests = int(os.environ["TRACE_TESTS"])

failures = []
for report in sorted(pathlib.Path(sys.argv[1]).rglob("*.xml")):
    try:
        tree = ET.parse(report)
    except ET.ParseError:
        continue
    for case in tree.iter("testcase"):
        bad = case.find("failure")
        if bad is None:
            bad = case.find("error")
        if bad is not None:
            where = f'{case.get("classname", "")}::{case.get("name", "")}'.lstrip(":")
            failures.append((where, bad, case))


def block(label, text, indent="      "):
    text = (text or "").strip()
    if not text:
        return
    lines = text.splitlines()
    print(f"{indent}--- {label} ---")
    for line in lines[:max_lines]:
        print(f"{indent}{line}")
    if len(lines) > max_lines:
        print(f"{indent}… {len(lines) - max_lines} more line(s); see the log above")


for where, bad, case in failures[:max_tests]:
    print(f"  {bad.tag.upper()}  {where}")
    message = (bad.get("message") or "").strip()
    for line in message.splitlines()[:max_lines]:
        print(f"      {line}")
    if (bad.text or "").strip() != message:
        block("traceback", bad.text)
    for tag, label in (("system-out", "stdout"), ("system-err", "stderr")):
        captured = case.find(tag)
        if captured is not None:
            block(label, captured.text)
    print()

if len(failures) > max_tests:
    rest = [w for w, _, _ in failures[max_tests:]]
    print(f"  … and {len(rest)} more failing test(s):")
    for where in rest[:50]:
        print(f"      {where}")
PY
)

# Nothing failed, or nothing wrote a report: say nothing. A summary that prints
# on a green run is noise people learn to scroll past.
[ -n "$tests" ] || exit 0

# stderr on purpose: the Harness log viewer prefixes stdout with `+` and stderr
# with `-`, and renders `-` in red. This puts the one part of a 40-minute log
# anyone needs in the part that is highlighted.
{
  printf '\n%s\n' "$BAR"
  printf 'TEST SUMMARY: failing tests\n'
  printf '%s\n' "$BAR"
  printf '%s\n' "$tests"
  printf '%s\n' "$BAR"
} >&2

exit 0
