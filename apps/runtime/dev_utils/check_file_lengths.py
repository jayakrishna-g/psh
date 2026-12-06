"""Keep the Runtime's Python files under 1,000 lines.

A new file over the limit fails. Files that were already over it when the rule
arrived are listed in ``file_length_baseline.json`` with their length then, and
may not grow past it. When one shrinks, ``--update`` lowers its entry (or drops
it once the file is under the limit); it never raises an entry or adds a file.

    python dev_utils/check_file_lengths.py            # check
    python dev_utils/check_file_lengths.py --update   # record files that shrank
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

LIMIT = 1000
ROOT = Path(__file__).resolve().parents[1]
BASELINE = ROOT / "file_length_baseline.json"
CHECKED = ("local_runtime", "cairnly_runtime", "dev_utils", "tests")


def line_count(path: Path) -> int:
    with path.open("rb") as fh:
        return sum(1 for _ in fh)


def measure() -> dict[str, int]:
    lengths: dict[str, int] = {}
    for top in CHECKED:
        for path in sorted((ROOT / top).rglob("*.py")):
            if "__pycache__" not in path.parts:
                lengths[path.relative_to(ROOT).as_posix()] = line_count(path)
    return lengths


def main(argv: list[str]) -> int:
    update = "--update" in argv
    baseline: dict[str, int] = json.loads(BASELINE.read_text()) if BASELINE.exists() else {}
    lengths = measure()
    errors: list[str] = []
    stale: list[str] = []
    lowered = dict(baseline)
    for path, lines in lengths.items():
        allowed = baseline.get(path)
        if allowed is None:
            if lines > LIMIT:
                errors.append(f"{path}: {lines} lines; new files must stay within {LIMIT}. Split it.")
        elif lines > allowed:
            errors.append(f"{path}: {lines} lines, over its recorded {allowed}. Shrink it, or split it under {LIMIT}.")
        elif lines < allowed:
            stale.append(f"{path}: now {lines} lines, recorded {allowed}")
            if lines > LIMIT:
                lowered[path] = lines
            else:
                lowered.pop(path)
    for path in baseline:
        if path not in lengths:
            stale.append(f"{path}: no longer exists")
            lowered.pop(path, None)
    if update and stale:
        BASELINE.write_text(json.dumps(dict(sorted(lowered.items())), indent=2) + "\n")
        print(f"Lowered {len(stale)} baseline entries.")
        stale = []
    for line in errors:
        print(f"error: {line}")
    for line in stale:
        print(f"error: {line}; run `python dev_utils/check_file_lengths.py --update` to lower the baseline.")
    if errors or stale:
        return 1
    print(f"{len(lengths)} files checked; {len(baseline)} grandfathered over {LIMIT} lines.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
