"""Wait out a model provider's rate limit, then send the same request again.

A rate limit is not a failure of the request: it lifts. Rather than switching
models or ending the turn, the request waits on the same model and resends,
and the turn carries on from where it stopped. The wait gives back the attempt
the rate-limited send used, so waiting never exhausts the request.

The 429 itself is the signal. The wait honours the provider's ``Retry-After``
when it sent one, and otherwise backs off a default interval, a bounded number
of times, before treating the 429 as an ordinary failure.
"""

from __future__ import annotations

import asyncio
import math
import time
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass
from email.utils import parsedate_to_datetime
from typing import Any

import structlog

logger = structlog.get_logger(__name__)

# How long a 429 without ``Retry-After`` backs off, and how many times in a row
# before it is treated as an ordinary failure.
_DEFAULT_WAIT_SECONDS = 30.0
_MAX_UNEXPLAINED_WAITS = 5
_MIN_WAIT_SECONDS = 1.0
# How often a waiting request checks it is still the one to send.
_POLL_SECONDS = 30.0
# The longest a single wait may last before the request fails instead.
_DEFAULT_MAX_WAIT_SECONDS = 240 * 60.0

RATE_LIMIT_STATUS = "waiting_for_rate_limit"


@dataclass(frozen=True, slots=True)
class RateLimitPlan:
    """When a rate-limited request may be sent again."""

    resume_at: float
    #: Structured limits behind the wait, when a provider reported any.
    limits: tuple[dict[str, Any], ...] = ()
    #: False when nothing but the 429 itself said the request was limited.
    explained: bool = False


def _duration(seconds: float) -> str:
    seconds = max(0, math.ceil(seconds))
    hours, rest = divmod(seconds, 3600)
    minutes, secs = divmod(rest, 60)
    if hours:
        return f"{hours}h {minutes:02d}m"
    if minutes:
        return f"{minutes}m {secs:02d}s"
    return f"{secs}s"


def rate_limit_status_event(
    resume_at: float,
    limits: Iterable[dict[str, Any]],
    *,
    now: float,
    user_message_id: str | None = None,
) -> dict[str, Any]:
    """The ``status`` event a client shows while a request waits out a limit."""
    wait = max(0.0, resume_at - now)
    event: dict[str, Any] = {
        "status": RATE_LIMIT_STATUS,
        "message": f"The model is rate limited. Continuing in {_duration(wait)}.",
        "resume_at": resume_at,
        "wait_seconds": math.ceil(wait),
        "rate_limits": [dict(limit) for limit in limits if isinstance(limit, dict)],
    }
    if user_message_id:
        event["user_message_id"] = user_message_id
    return event


def retry_after_seconds(error: BaseException, *, now: float | None = None) -> float | None:
    """A ``Retry-After`` the provider sent with the failed response, in seconds."""
    seen: set[int] = set()
    current: BaseException | None = error
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        for holder in (getattr(current, "response", None), current):
            headers = getattr(holder, "headers", None)
            value = headers.get("retry-after") if hasattr(headers, "get") else None
            if isinstance(value, str) and value.strip():
                seconds = _parse_retry_after(value.strip(), now=now)
                if seconds is not None:
                    return seconds
        current = current.__cause__ or current.__context__
    return None


def _parse_retry_after(value: str, *, now: float | None) -> float | None:
    if value.isascii() and value.isdigit():
        return float(value)
    try:
        moment = parsedate_to_datetime(value)
    except (TypeError, ValueError):
        return None
    return max(0.0, moment.timestamp() - (time.time() if now is None else now))


class ModelRateLimitWait:
    """Plans and runs one turn's rate-limit waits for one model.

    A 429 waits ``Retry-After`` (when ``honor_retry_after``) or
    ``default_wait``, at most ``max_unexplained`` times in a row, and never
    longer than ``max_wait``.
    """

    def __init__(
        self,
        *,
        model: str | None = None,
        clock: Callable[[], float] = time.time,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        default_wait: float = _DEFAULT_WAIT_SECONDS,
        max_unexplained: int = _MAX_UNEXPLAINED_WAITS,
        max_wait: float | None = _DEFAULT_MAX_WAIT_SECONDS,
        honor_retry_after: bool = True,
        poll_seconds: float = _POLL_SECONDS,
    ) -> None:
        self.model = model
        self.clock = clock
        self.sleep = sleep
        self.default_wait = default_wait
        self.max_unexplained = max_unexplained
        #: A wait expected to outlast this fails the request instead.
        self.max_wait = max_wait
        self.honor_retry_after = honor_retry_after
        self.poll_seconds = poll_seconds
        self.unexplained = 0

    def reset(self) -> None:
        """A new model request starts with its full allowance of waits."""
        self.unexplained = 0

    async def plan(self, error: BaseException) -> RateLimitPlan | None:
        """When to send again, or None when this 429 should fail as usual."""
        now = self.clock()
        if self.unexplained >= self.max_unexplained:
            return None
        delay = retry_after_seconds(error, now=now) if self.honor_retry_after else None
        delay = self.default_wait if delay is None else delay
        if self.max_wait is not None and delay > self.max_wait:
            logger.info(
                "model_rate_limit_wait_too_long",
                wait_seconds=round(delay),
                max_wait_seconds=self.max_wait,
            )
            return None
        self.unexplained += 1
        return RateLimitPlan(now + max(delay, _MIN_WAIT_SECONDS))

    async def wait(
        self,
        plan: RateLimitPlan,
        *,
        emit: Callable[[str, dict[str, Any]], Awaitable[None]],
        validate: Callable[[], Awaitable[None]] | None = None,
        persist: Callable[[RateLimitPlan], Awaitable[None]] | None = None,
        user_message_id: str | None = None,
    ) -> None:
        """Wait until ``plan.resume_at``; ``validate`` raises to abandon the wait."""
        logger.info(
            "model_rate_limit_wait",
            wait_seconds=round(plan.resume_at - self.clock(), 1),
            explained=plan.explained,
        )
        if persist is not None:
            await persist(plan)
        await emit("status", rate_limit_status_event(
            plan.resume_at, plan.limits, now=self.clock(), user_message_id=user_message_id,
        ))
        while True:
            if validate is not None:
                await validate()
            remaining = plan.resume_at - self.clock()
            if remaining <= 0:
                break
            # Wake periodically so an abandoned request stops waiting promptly.
            await self.sleep(min(remaining, self.poll_seconds))
        resumed: dict[str, Any] = {"status": "running", "message": "Rate limit lifted. Continuing…"}
        if user_message_id:
            resumed["user_message_id"] = user_message_id
        await emit("status", resumed)
