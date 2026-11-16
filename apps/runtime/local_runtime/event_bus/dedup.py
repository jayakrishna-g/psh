"""Per-scope sequence de-duplication for idempotent saga handlers.

The bus assigns a monotonic ``sequence`` per ``(domain, scope_key)``. A saga
that must act at-most-once per fact records the highest sequence it has handled
for each scope and ignores anything not strictly newer. This makes handlers
idempotent under redelivery and guards against event cycles (P7).

Injected as a dependency (one instance per app, overridden per test) rather than
a module global, so handlers stay declarative and stateless.
"""

from __future__ import annotations


class SagaDedup:
    """Tracks the highest handled sequence per ``(domain, scope)``."""

    def __init__(self) -> None:
        self._seen: dict[tuple[str, str], int] = {}

    def first_time(self, domain: str, scope: str | None, sequence: int) -> bool:
        """Return True the first time a strictly-newer sequence is seen.

        Returns False for a replayed or out-of-order (<=) sequence."""

        key = (domain, scope or "")
        last = self._seen.get(key, 0)
        if sequence <= last:
            return False
        self._seen[key] = sequence
        return True
