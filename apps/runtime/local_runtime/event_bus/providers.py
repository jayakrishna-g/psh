"""Event-handler dependency providers (markers).

The event dispatcher does not support ``fastapi.Request`` (no HTTP request
exists for a bus event), so handlers cannot reuse the ``request.app.state``
providers in ``local_runtime/deps.py``. Instead these bare markers are
**overridden at the composition root** via
``runtime_events.dependency_overrides[...] = lambda: <real instance>`` — the
same override model FastAPI uses for tests, here used for production wiring too.

A handler declares e.g. ``manager: SessionManager = Depends(get_session_manager)``;
if the marker was never overridden it raises loudly rather than returning a
half-built object.
"""

from __future__ import annotations

from typing import Any


class ProviderNotConfiguredError(RuntimeError):
    """Raised when an event provider marker was not overridden at startup."""


def get_session_manager() -> Any:
    raise ProviderNotConfiguredError(
        "get_session_manager must be overridden on the RuntimeEventApp at startup"
    )


def get_socket_emitter() -> Any:
    raise ProviderNotConfiguredError(
        "get_socket_emitter must be overridden on the RuntimeEventApp at startup"
    )


def get_saga_dedup() -> Any:
    raise ProviderNotConfiguredError(
        "get_saga_dedup must be overridden on the RuntimeEventApp at startup"
    )


def get_runtime_settings() -> Any:
    raise ProviderNotConfiguredError(
        "get_runtime_settings must be overridden on the RuntimeEventApp at startup"
    )
