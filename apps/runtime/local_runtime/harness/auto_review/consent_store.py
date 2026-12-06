"""Approvals the user chose to keep, written where they can see and undo them.

Consent lived only in memory, so a scope the user approved on Monday was a
fresh question on Tuesday. That is the reported complaint in its slowest form:
nothing accumulates, and the mode never gets quieter.

Four properties, because a permission that outlives the session has to earn it:

*labelled*  -- the file says what was approved, when, and whether the user
               clicked a button or typed a reply, in the words they were shown.
*controlled* -- ``remember_approvals: false`` in ``.cairnly/auto-review.json``
               stops it being written or read at all.
*revocable* -- it is one JSON file beside ``permissions.json``; deleting the
               file, or one entry in it, revokes. Nothing else holds the state.
*bounded*   -- only scopes are stored, never an action that passed the floor,
               and entries older than ``MAX_AGE_DAYS`` are ignored and dropped
               on the next write.

The last one is the load-bearing one. A *scope* is checked after the safety
floor, so the worst a remembered one can do is skip the review model for a
command of a kind the user already allowed. An approval that reached past the
floor -- a delete, a force push, a credential upload -- is never written here,
so a destructive action is explicitly asked again in a new session. That is the
difference between making the mode quieter and making it forgetful about the
things that matter.
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path

logger = logging.getLogger(__name__)

__all__ = ["ConsentStore", "RememberedApproval", "FILENAME", "MAX_AGE_DAYS"]

FILENAME = "auto-review-consent.json"
MAX_AGE_DAYS = 30
_MAX_ENTRIES = 200

_README = (
    "Commands you approved in Auto mode and chose to keep. Auto mode skips the "
    "review model for commands matching a pattern here. Delete this file, or any "
    "entry in it, to revoke. Destructive, exfiltrating and security-degrading "
    "actions are never recorded here and are always asked again. Set "
    '"remember_approvals": false in auto-review.json to switch this off.'
)


@dataclass(frozen=True)
class RememberedApproval:
    """One kept approval, in the terms the user was shown it."""

    pattern: str
    label: str
    approved_at: str
    route: str

    def as_json(self) -> dict[str, str]:
        return {
            "pattern": self.pattern,
            "label": self.label,
            "approvedAt": self.approved_at,
            "route": self.route,
        }

    @classmethod
    def from_json(cls, raw: object) -> RememberedApproval | None:
        if not isinstance(raw, dict):
            return None
        pattern = raw.get("pattern")
        if not isinstance(pattern, str) or not pattern.strip():
            return None
        return cls(
            pattern=pattern.strip(),
            label=str(raw.get("label") or ""),
            approved_at=str(raw.get("approvedAt") or ""),
            route=str(raw.get("route") or "unknown"),
        )

    def is_fresh(self, now: datetime, max_age: timedelta) -> bool:
        """Whether this entry is recent enough to still count.

        An unparseable or missing timestamp is treated as stale rather than as
        eternal: a corrupt file must narrow what is permitted, never widen it.
        """

        try:
            when = datetime.fromisoformat(self.approved_at)
        except ValueError:
            return False
        if when.tzinfo is None:
            when = when.replace(tzinfo=UTC)
        return now - when <= max_age


class ConsentStore:
    """Reads and writes the kept-approvals file. Never raises at the caller."""

    def __init__(self, path: Path | None = None, *, enabled: bool = True) -> None:
        self._path = path
        self._enabled = enabled

    @classmethod
    def for_workspace(
        cls, workspace_root: Path | str | None, *, enabled: bool = True
    ) -> ConsentStore:
        if workspace_root is None:
            return cls(path=None, enabled=enabled)
        return cls(path=Path(workspace_root) / ".cairnly" / FILENAME, enabled=enabled)

    @property
    def enabled(self) -> bool:
        return self._enabled and self._path is not None

    @property
    def _file(self) -> Path:
        assert self._path is not None  # used only while enabled
        return self._path

    def load(self) -> list[RememberedApproval]:
        """Fresh entries, newest last. Any problem reading yields nothing."""

        if not self.enabled:
            return []
        try:
            raw = json.loads(self._file.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return []
        except (OSError, json.JSONDecodeError):
            logger.warning("could not read kept approvals; treating as empty", exc_info=True)
            return []
        entries = raw.get("approvals") if isinstance(raw, dict) else None
        if not isinstance(entries, list):
            return []
        now = datetime.now(UTC)
        max_age = timedelta(days=MAX_AGE_DAYS)
        kept = [
            approval
            for approval in (RememberedApproval.from_json(item) for item in entries)
            if approval is not None and approval.is_fresh(now, max_age)
        ]
        return kept[-_MAX_ENTRIES:]

    def remember(self, pattern: str, label: str, route: str) -> None:
        """Add or refresh one kept approval. A write failure is not fatal."""

        if not self.enabled or not pattern.strip():
            return
        approval = RememberedApproval(
            pattern=pattern.strip(),
            label=label,
            approved_at=datetime.now(UTC).isoformat(timespec="seconds"),
            route=route,
        )
        kept = [existing for existing in self.load() if existing.pattern != approval.pattern]
        kept.append(approval)
        kept = kept[-_MAX_ENTRIES:]
        body = {
            "_readme": _README,
            "version": 1,
            "approvals": [entry.as_json() for entry in kept],
        }
        try:
            self._file.parent.mkdir(parents=True, exist_ok=True)
            self._file.write_text(
                json.dumps(body, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
            )
        except OSError:
            # Losing the record must never break the run it was recording.
            logger.warning("could not write kept approvals", exc_info=True)
