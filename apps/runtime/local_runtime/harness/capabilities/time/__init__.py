"""Current-time capability — a shared read-only clock for every agent."""

from local_runtime.harness.capabilities.time.capability import (
    TimeCapability,
    _now_context,
)

__all__ = ["TimeCapability", "_now_context"]
