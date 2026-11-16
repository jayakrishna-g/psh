"""A read-only ``current_time`` tool available to every agent.

Any agent fetches the current time on demand instead of having a live clock
baked into the cached system prompt. A per-turn timestamp in the instructions
would change every turn and bust prompt-cache reuse; a single read-only tool
sidesteps that while keeping "now" accurate.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from local_runtime.harness.deps import HarnessDeps
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.tools import Tool
from pydantic_ai.toolsets import AbstractToolset, FunctionToolset

TIME_SERVER_ID = "time"

CURRENT_TIME_TOOL_NAME = "current_time"

_CURRENT_TIME_TOOL_DESCRIPTION = (
    "Return the current date and time. Takes no arguments and is already correct "
    "for the user's timezone. Output is an ISO 8601 timestamp carrying the local "
    "UTC offset and weekday, shaped `<YYYY-MM-DD>T<HH:MM:SS>±<HH:MM> (Weekday, TZ)`. "
    "Call this before resolving any relative time (today/tomorrow/4pm — count from "
    "the weekday it returns) or building a calendar start/end timestamp; you have "
    "no other clock. Before creating or updating an event, state the resolved "
    "absolute time back to the user so a misread is caught first. Read-only; never "
    "shell out to node/python/date to get the time."
)


def _now_context(user_timezone: str | None = None) -> str:
    """Human+ISO current time with UTC offset and weekday, e.g.
    ``2026-07-22T16:00:00-07:00 (Tuesday, PDT)`` — the reference the model uses
    to resolve "today"/"tomorrow"/"4pm" into an ISO 8601 timestamp without
    shelling out.

    Uses the user's IANA ``user_timezone`` preference when set (so the desktop
    can override a mis-set host clock); otherwise the runtime host's local
    timezone. An unknown/blank preference silently falls back to host local, so
    a bad value can never break the tool.
    """
    now: datetime | None = None
    if user_timezone:
        try:
            now = datetime.now(ZoneInfo(user_timezone.strip()))
        except (ZoneInfoNotFoundError, ValueError):
            now = None
    if now is None:
        now = datetime.now().astimezone()
    iso = now.isoformat(timespec="seconds")
    tzname = now.tzname() or "local"
    return f"{iso} ({now:%A}, {tzname})"


@dataclass
class TimeCapability(AbstractCapability[HarnessDeps]):
    """Exposes a single read-only ``current_time`` tool to every agent.

    Not gated on any other capability. Read-only, so it is never wrapped in an approval
    toolset and the same toolset serves both the main agent and sub-agents.
    """

    # User's IANA timezone preference (e.g. "Asia/Shanghai"). Overrides the host
    # OS timezone when resolving relative meeting times. Unset -> host local.
    user_timezone: str | None = None

    def get_toolset(self) -> AbstractToolset[Any] | None:
        user_timezone = self.user_timezone

        async def _current_time() -> str:
            # Fetched on demand so no live clock lives in the cached system
            # prompt. Reuses _now_context so the user's timezone preference still
            # overrides a mis-set host clock; no subprocess, cross-platform.
            return _now_context(user_timezone)

        return FunctionToolset[Any](
            [
                Tool[Any](
                    _current_time,
                    name=CURRENT_TIME_TOOL_NAME,
                    description=_CURRENT_TIME_TOOL_DESCRIPTION,
                ),
            ],
            id=TIME_SERVER_ID,
        )
