"""What ran while nobody was watching.

Auto mode's whole premise is that the user stops seeing each approval prompt.
That trade is only acceptable if they can see afterwards what was decided on
their behalf — otherwise the mode converts visible decisions into invisible
ones, which is strictly worse than the prompts it removed.

So every decision is recorded, allowed and blocked alike, with which layer made
it.

Blocks are visible anyway — the denial goes back as a tool result the user can
read in the transcript. **Allows are the invisible half**, and they are exactly
the half worth reviewing, so the record has to outlive the process. It is
therefore written to ``<workspace>/.cairnly/auto-review-log.jsonl``: next to
``permissions.json``, where a user already looks for what cairnly is allowed to do,
in a format they can read without the app running.

The in-memory ring stays for the current session. Neither is an audit database:
the ring is capped, the file is truncated when it grows past a ceiling, and a
write failure is swallowed — losing a log line must never break the run it was
recording.
"""

from __future__ import annotations

import json
import logging
from collections import deque
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from local_runtime.harness.auto_review.context import redact_payload
from local_runtime.harness.auto_review.reviewer import ReviewOutcome

logger = logging.getLogger(__name__)

__all__ = ["AutoReviewRecord", "AutoReviewLog", "LOG_FILENAME"]

LOG_FILENAME = "auto-review-log.jsonl"
_MAX_RECORDS = 200
# A long unattended session can make thousands of decisions. The file is a
# review surface, not storage: past this it is restarted rather than grown.
_MAX_FILE_BYTES = 2_000_000


@dataclass(frozen=True)
class AutoReviewRecord:
    """One decision, in the shape the UI renders."""

    at: str
    tool: str
    args: dict[str, Any]
    allowed: bool
    reason: str
    category: str
    decided_by: str
    prompt_version: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "at": self.at,
            "tool": self.tool,
            "args": self.args,
            "allowed": self.allowed,
            "reason": self.reason,
            "category": self.category,
            "decidedBy": self.decided_by,
            "promptVersion": self.prompt_version,
        }


class AutoReviewLog:
    """Bounded per-session record of auto-review decisions."""

    def __init__(
        self,
        max_records: int = _MAX_RECORDS,
        path: Path | None = None,
    ) -> None:
        self._records: deque[AutoReviewRecord] = deque(maxlen=max_records)
        self._path = path

    @classmethod
    def for_workspace(cls, workspace_root: Path | None) -> AutoReviewLog:
        """The log for one workspace, beside its permissions file."""

        if workspace_root is None:
            return cls()
        return cls(path=Path(workspace_root) / ".cairnly" / LOG_FILENAME)

    def record(self, tool: str, args: dict[str, Any], outcome: ReviewOutcome) -> None:
        record = AutoReviewRecord(
            at=datetime.now(UTC).isoformat(timespec="seconds"),
            tool=tool,
            # Same redaction as the reviewer's own input: this file is meant to
            # be read, and may be copied into a bug report.
            args=redact_payload(args),
            allowed=outcome.allowed,
            reason=outcome.reason,
            category=outcome.category,
            decided_by=outcome.decided_by,
            prompt_version=outcome.prompt_version,
        )
        self._records.append(record)
        self._append_to_file(record)

    def note(self, category: str, reason: str, detail: dict[str, Any] | None = None) -> None:
        """Record something about the session itself, not a single tool call.

        Used for facts the user needs in order to read the rest of the log —
        chiefly which of their allow rules auto mode declined to inherit. That
        list was previously collected and dropped on the floor, so a run behaved
        differently from a non-auto one with nothing anywhere to say why.
        """

        self.record(
            "(session)",
            detail or {},
            ReviewOutcome(False, reason, category, "session"),
        )

    def _append_to_file(self, record: AutoReviewRecord) -> None:
        if self._path is None:
            return
        try:
            self._path.parent.mkdir(parents=True, exist_ok=True)
            if self._path.exists() and self._path.stat().st_size > _MAX_FILE_BYTES:
                self._trim_to_recent_tail()
            with self._path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(record.to_dict(), ensure_ascii=False) + "\n")
        except Exception:  # see module docstring
            logger.warning("could not append to the auto-review log", exc_info=True)

    def _trim_to_recent_tail(self) -> None:
        """Drop the oldest half rather than the whole file.

        Unlinking inverted the point of the log: the accountability record
        vanished precisely in the long unattended sessions it exists for, and
        what the user found afterwards was an almost-empty file rather than a
        truncated one. Recent decisions are the ones worth keeping.
        """

        assert self._path is not None
        try:
            lines = self._path.read_text(encoding="utf-8").splitlines()
        except (OSError, UnicodeDecodeError):
            self._path.unlink(missing_ok=True)
            return
        keep = lines[len(lines) // 2 :]
        self._path.write_text(
            "\n".join(keep) + ("\n" if keep else ""), encoding="utf-8"
        )

    @property
    def records(self) -> tuple[AutoReviewRecord, ...]:
        return tuple(self._records)

    def allowed(self) -> tuple[AutoReviewRecord, ...]:
        """Just the ones that ran unattended — the interesting half."""

        return tuple(r for r in self._records if r.allowed)

    def blocked(self) -> tuple[AutoReviewRecord, ...]:
        return tuple(r for r in self._records if not r.allowed)

    def summary(self) -> dict[str, Any]:
        allowed = sum(1 for r in self._records if r.allowed)
        return {
            "total": len(self._records),
            "allowed": allowed,
            "blocked": len(self._records) - allowed,
            "records": [r.to_dict() for r in self._records],
        }

    def extend(self, records: Iterable[AutoReviewRecord]) -> None:
        self._records.extend(records)
