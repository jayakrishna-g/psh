"""The attributes every part of ``SchedulerService`` shares.

``SchedulerService`` is assembled from parts, the way ``MessageStore`` is
assembled from its own bases (see ``persistence/chat/message_store_base.py``).
Each part needs the collaborators the service is constructed with, so they are
declared once here and inherited, rather than repeated -- and rather than as
properties, which the type checker rejects as read-only overrides of the
service's own assignments.
"""

from __future__ import annotations

from typing import Any


class SchedulerServiceBase:
    """What each part of the service may rely on being there.

    Annotations only: the real values are assigned by
    ``SchedulerService.__init__``, except ``workspace_store``, which the service
    exposes as a read-only property, so it is declared here as a method.
    This base is never instantiated.
    """

    _manager: Any
    _settings: Any
    _store: Any
    _chat_stream: Any
    _wakes: Any
    _publisher: Any

    @property
    def workspace_store(self) -> Any:  # pragma: no cover - a property on the service
        raise NotImplementedError

    def _timezone_for(self, task: Any) -> Any:  # pragma: no cover - on the service
        raise NotImplementedError


def _short(value: Any, limit: int) -> str | None:
    """Truncate a provider-supplied blob for the run log, or drop it."""
    if value is None:
        return None
    text = value if isinstance(value, str) else str(value)
    return text[:limit] or None
