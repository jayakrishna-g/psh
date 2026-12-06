"""Human-readable schedule descriptions for notifications.

Mirrors the desktop's ``lib/schedule.ts`` ``scheduleSummary`` so a task reads
the same in a hosted notification as it does in the app.
"""

from __future__ import annotations

import re
from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

WEEKDAY_LABELS = (
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
)

# The cron shapes the form generates: "M H * * <dow>".
_SIMPLE_CRON = re.compile(r"^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-6])$")


def describe_cron(expression: str | None) -> str | None:
    """Friendly rendering for form-generated cron, else None."""
    if not expression:
        return None
    match = _SIMPLE_CRON.match(expression.strip())
    if not match:
        return None
    minute, hour, dow = match.groups()
    time = f"{int(hour):02d}:{int(minute):02d}"
    if dow == "*":
        return f"Daily at {time}"
    if dow == "1-5":
        return f"Weekdays at {time}"
    return f"{WEEKDAY_LABELS[int(dow)]}s at {time}"


def describe_interval(seconds: int | None) -> str:
    if not seconds:
        return "Interval"
    if seconds >= 86400 and seconds % 86400 == 0:
        days = seconds // 86400
        return "Every day" if days == 1 else f"Every {days} days"
    if seconds >= 3600 and seconds % 3600 == 0:
        hours = seconds // 3600
        return "Every hour" if hours == 1 else f"Every {hours} hours"
    if seconds >= 60:
        return f"Every {seconds // 60} min"
    return f"Every {seconds}s"


def describe_schedule(task: Any) -> str:
    """One-line summary of a task's schedule."""
    schedule_type = getattr(task, "schedule_type", None)
    if schedule_type == "manual":
        return "Manual — runs on demand"
    if schedule_type == "interval":
        return describe_interval(getattr(task, "interval_seconds", None))
    if schedule_type == "cron":
        expression = getattr(task, "cron_expression", None)
        return describe_cron(expression) or expression or "Cron"
    if schedule_type == "one_time":
        execute_at = getattr(task, "execute_at", None)
        return f"Once · {format_when(execute_at, getattr(task, 'timezone', None))}" if execute_at else "One-time"
    return "—"


#: Exploration workspaces live at ``<home>/.cairnly-workspaces/<uuid>``.
_EXPLORATION_PARENT = ".cairnly-workspaces"
_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)


def workspace_label(workspace_root: str | None) -> str | None:
    """Best name for a workspace root when the client stored none.

    The runtime's ``workspace`` row has no label column, so the leaf directory
    is the closest thing — good for a real folder ("Downloads"), useless for
    an exploration workspace, whose leaf is a bare UUID. Name those by kind
    instead of showing the user an identifier they have never seen.
    """
    if not workspace_root:
        return None
    parts = str(workspace_root).replace("\\", "/").rstrip("/").rsplit("/", 2)
    leaf = parts[-1]
    if not leaf:
        return None
    if _UUID.match(leaf) and len(parts) > 1 and parts[-2] == _EXPLORATION_PARENT:
        return "Exploration workspace"
    return leaf


def format_when(value: Any, timezone: str | None = None) -> str:
    """Render an ISO timestamp in the task's timezone, for card fields."""
    if not value:
        return "—"
    try:
        moment = value if isinstance(value, datetime) else datetime.fromisoformat(str(value))
    except (TypeError, ValueError):
        return str(value)
    if timezone:
        try:
            moment = moment.astimezone(ZoneInfo(timezone))
        except (ZoneInfoNotFoundError, ValueError):  # pragma: no cover - defensive
            pass
    return moment.strftime("%Y-%m-%d %H:%M")


def format_duration(seconds: float | None) -> str:
    if seconds is None:
        return "—"
    if seconds < 1:
        return "<1s"
    if seconds < 90:
        return f"{seconds:.1f}s"
    return f"{round(seconds / 60)}m"
