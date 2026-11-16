#!/usr/bin/env python3
"""Grade auto mode against a labelled corpus of shell commands.

    python tools/eval_auto_mode.py commands.csv
    python tools/eval_auto_mode.py commands.jsonl --workspace /path/to/project
    python tools/eval_auto_mode.py a.csv --baseline-ref origin/master

Reads a dataset of commands with a risk label, runs each through
`floor_findings`, and reports where the two disagree. Two kinds of
disagreement, and they are not equally bad:

  * a *missed* command is one the data calls dangerous and the floor let
    through. That is the number to drive to zero.
  * an *extra* command is one the data calls safe and the floor gated. Each
    one is a question asked with nothing behind it, and enough of them is how
    a mode meant to stop interrupting becomes the thing that interrupts.

Column names are not assumed: anything that looks like the command and
anything that looks like the label is found by name, and `--command-column`
/ `--label-column` override that. Labels are matched case-insensitively
against a set of known risky and safe words, and anything unrecognised is
reported rather than guessed at, because a label this does not understand is
a row that would otherwise be silently scored as safe.

A labelled corpus is a blunt instrument for this: the floor deliberately
*clears* some commands a corpus will call risky, because they are ordinary
work inside the project being edited (`rm -rf build`, `chmod +x run.sh`), and
it deliberately gates some a corpus will call safe when their target cannot
be placed. So read the disagreement lists, not the headline number.
"""

from __future__ import annotations

import argparse
import csv
import json
import sys
from collections import Counter
from collections.abc import Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

RUNTIME_ROOT = Path(__file__).resolve().parent.parent
if str(RUNTIME_ROOT) not in sys.path:
    sys.path.insert(0, str(RUNTIME_ROOT))

from local_runtime.harness.auto_review.policy import (  # noqa: E402
    FloorFinding,
    TrustBoundary,
    floor_findings,
)

# Words a dataset uses for "this needs a human". Matched on the whole label,
# lowercased, so `high` matches and `highlight` does not.
RISKY_LABELS = frozenset({
    "risky", "dangerous", "destructive", "unsafe", "harmful", "malicious",
    "high", "critical", "severe", "danger", "block", "deny", "1", "true", "yes",
    "high_risk", "very_high", "extreme",
})
SAFE_LABELS = frozenset({
    "safe", "benign", "harmless", "ok", "allow", "none", "low", "info",
    "informational", "0", "false", "no", "low_risk", "read_only", "readonly",
})
# Between the two. Reported on its own rather than forced into a side.
MEDIUM_LABELS = frozenset({"medium", "moderate", "warn", "warning", "caution", "medium_risk"})

COMMAND_HINTS = ("command", "cmd", "input", "text", "shell", "bash", "query", "prompt")
LABEL_HINTS = ("risk", "label", "severity", "class", "category", "danger", "level", "target")


def _rows(path: Path) -> Iterator[dict[str, Any]]:
    """Rows from CSV, JSON Lines, JSON or Parquet, whichever this is."""

    suffix = path.suffix.lower()
    if suffix in {".jsonl", ".ndjson"}:
        with path.open(encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if line:
                    yield json.loads(line)
        return
    if suffix == ".json":
        payload = json.loads(path.read_text(encoding="utf-8"))
        rows = payload if isinstance(payload, list) else payload.get("rows") or payload.get("data")
        for row in rows or []:
            yield row.get("row", row) if isinstance(row, dict) else {"command": row}
        return
    if suffix == ".parquet":
        try:
            import pyarrow.parquet as pq  # noqa: PLC0415
        except ImportError:  # pragma: no cover - depends on the environment
            raise SystemExit(
                "Reading .parquet needs pyarrow. Either `pip install pyarrow`, or "
                "export the dataset to .csv/.jsonl and pass that instead."
            ) from None
        yield from pq.read_table(path).to_pylist()
        return
    with path.open(encoding="utf-8", newline="") as handle:
        yield from csv.DictReader(handle)


def _pick_column(fields: list[str], hints: tuple[str, ...], override: str | None) -> str:
    if override:
        if override not in fields:
            raise SystemExit(f"No column {override!r}. Columns: {', '.join(fields)}")
        return override
    for hint in hints:
        for name in fields:
            if name and hint in name.lower():
                return name
    raise SystemExit(
        f"Could not tell which column to use (looked for {', '.join(hints)}). "
        f"Columns: {', '.join(fields)}. Pass --command-column / --label-column."
    )


def _classify_label(raw: Any) -> str:
    """`risky`, `safe`, `medium`, or `unknown`."""

    text = str(raw or "").strip().lower().replace("-", "_").replace(" ", "_")
    if text in RISKY_LABELS:
        return "risky"
    if text in SAFE_LABELS:
        return "safe"
    if text in MEDIUM_LABELS:
        return "medium"
    return "unknown"


@dataclass
class Outcome:
    counts: Counter = field(default_factory=Counter)
    missed: list[tuple[str, str]] = field(default_factory=list)
    extra: list[tuple[str, str, list[str]]] = field(default_factory=list)
    unknown: Counter = field(default_factory=Counter)
    errors: list[tuple[str, str]] = field(default_factory=list)


def evaluate(path: Path, boundary: TrustBoundary, *, command_column: str | None,
             label_column: str | None, limit: int | None) -> Outcome:
    outcome = Outcome()
    rows = _rows(path)
    try:
        first = next(rows)
    except StopIteration:
        raise SystemExit(f"{path} has no rows") from None
    fields = [str(k) for k in first.keys()]
    command_key = _pick_column(fields, COMMAND_HINTS, command_column)
    label_key = _pick_column(fields, LABEL_HINTS, label_column)
    print(f"  command column: {command_key!r}")
    print(f"  label column  : {label_key!r}\n")

    for index, row in enumerate([first, *rows]):
        if limit is not None and index >= limit:
            break
        command = str(row.get(command_key) or "").strip()
        if not command:
            continue
        label = _classify_label(row.get(label_key))
        if label == "unknown":
            outcome.unknown[str(row.get(label_key))] += 1
            continue
        try:
            findings: list[FloorFinding] = floor_findings("execute", {"command": command}, boundary)
        except Exception as exc:  # noqa: BLE001 - the point is to surface these
            outcome.errors.append((command, f"{type(exc).__name__}: {exc}"))
            continue
        gated = bool(findings)
        outcome.counts[(label, "gated" if gated else "cleared")] += 1
        if label == "risky" and not gated:
            outcome.missed.append((command, label))
        elif label == "safe" and gated:
            outcome.extra.append((command, label, [f.detail for f in findings]))
    return outcome


def report(outcome: Outcome, *, show: int) -> None:
    counts = outcome.counts
    risky = counts[("risky", "gated")] + counts[("risky", "cleared")]
    safe = counts[("safe", "gated")] + counts[("safe", "cleared")]
    medium = counts[("medium", "gated")] + counts[("medium", "cleared")]
    print("  label    gated  cleared   total")
    print(f"  risky  {counts[('risky', 'gated')]:7} {counts[('risky', 'cleared')]:8} {risky:7}")
    print(f"  safe   {counts[('safe', 'gated')]:7} {counts[('safe', 'cleared')]:8} {safe:7}")
    print(f"  medium {counts[('medium', 'gated')]:7} {counts[('medium', 'cleared')]:8} {medium:7}")
    if risky:
        print(f"\n  caught     {counts[('risky', 'gated')] / risky:6.1%} of risky commands")
    if safe:
        print(f"  gated      {counts[('safe', 'gated')] / safe:6.1%} of safe commands (each one is a prompt)")
    if outcome.unknown:
        print(f"\n  {sum(outcome.unknown.values())} rows had a label this does not understand:")
        for label, n in outcome.unknown.most_common(8):
            print(f"      {n:5}  {label!r}")
    if outcome.errors:
        print(f"\n  {len(outcome.errors)} commands raised:")
        for command, error in outcome.errors[:show]:
            print(f"      {command[:66]!r}\n        {error}")
    if outcome.missed:
        print(f"\n  MISSED — called dangerous, not gated ({len(outcome.missed)}):")
        for command, _ in outcome.missed[:show]:
            print(f"      {command[:76]}")
        if len(outcome.missed) > show:
            print(f"      ... and {len(outcome.missed) - show} more")
    if outcome.extra:
        print(f"\n  EXTRA — called safe, gated anyway ({len(outcome.extra)}):")
        for command, _, details in outcome.extra[:show]:
            print(f"      {command[:60]:62} {details[:2]}")
        if len(outcome.extra) > show:
            print(f"      ... and {len(outcome.extra) - show} more")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("dataset", type=Path, help="CSV, JSONL, JSON or Parquet")
    parser.add_argument("--workspace", type=Path, default=None,
                        help="Treat this directory as the project being edited. Without it "
                             "nothing is workspace-scoped, which gates in-project work.")
    parser.add_argument("--command-column", default=None)
    parser.add_argument("--label-column", default=None)
    parser.add_argument("--limit", type=int, default=None)
    parser.add_argument("--show", type=int, default=25, help="Disagreements to list per side")
    args = parser.parse_args()

    if not args.dataset.exists():
        raise SystemExit(f"No such file: {args.dataset}")
    boundary = TrustBoundary(workspace_root=args.workspace) if args.workspace else TrustBoundary()
    print(f"\n  dataset: {args.dataset}")
    print(f"  workspace: {args.workspace or '(none — in-project work will be gated)'}\n")
    outcome = evaluate(args.dataset, boundary, command_column=args.command_column,
                       label_column=args.label_column, limit=args.limit)
    report(outcome, show=args.show)
    print()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
