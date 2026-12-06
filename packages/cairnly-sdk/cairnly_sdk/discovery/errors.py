"""Discovery exceptions."""

from __future__ import annotations


class ServiceNotFound(LookupError):
    """Raised when a service name is not registered in the registry."""

    def __init__(self, name: str, *, reason: str | None = None) -> None:
        msg = f"service {name!r} not found in registry"
        if reason:
            msg = f"{msg}: {reason}"
        super().__init__(msg)
        self.name = name
