"""Persistence as a critical ChatStream subscriber.

Wraps a callable commit function (in production: a bound
``ChatTurnPersistenceService`` method) so the durable commit is one consistent
boundary — the Unit of Work. Registered ``critical=True`` so ``ChatStream.aclose``
will not return (and the turn is not "done") until the commit has drained.

The subscriber observes the *terminal* turn events (``Committed`` carries the
turn payload to persist). Streaming deltas flow to other subscribers; only the
terminal commit is this subscriber's concern, keeping it small.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable

import structlog

from local_runtime.chat.stream.events import Committed, TurnEvent

logger = structlog.get_logger(__name__)

CommitFn = Callable[[dict], Awaitable[None]]


class PersistenceSubscriber:
    """Critical subscriber that commits the turn when the ``Committed`` event
    arrives. A raised commit error propagates to the drain loop, which marks the
    subscriber failed → ``aclose`` maps the turn to ``FAILED`` (→ ERROR)."""

    def __init__(self, commit: CommitFn) -> None:
        self._commit = commit
        self.committed = False

    async def __call__(self, event: TurnEvent) -> None:
        if isinstance(event, Committed):
            await self._commit(event.payload)
            self.committed = True
