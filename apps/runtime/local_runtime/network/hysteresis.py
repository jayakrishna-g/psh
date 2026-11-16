"""Hysteresis counter — debounce flap before a network transition.

Pure, no IO. The network probe feeds raw signals; a transition only fires after
``threshold`` *consecutive* signals of the same kind. An opposite signal resets
the run. This suppresses flap (alternating signals never trip), which is the
determinism lever for the Network state machine.
"""

from __future__ import annotations


class HysteresisCounter:
    """Counts consecutive same-kind signals; trips on the Nth."""

    def __init__(self, *, threshold: int) -> None:
        if threshold < 1:
            raise ValueError("threshold must be >= 1")
        self._threshold = threshold
        self._current: str | None = None
        self._count = 0

    def record(self, signal: str) -> bool:
        """Record a signal. Return True exactly when this signal completes a run
        of ``threshold`` consecutive identical signals (then resets the run so
        the next trip needs a fresh ``threshold``)."""
        if signal == self._current:
            self._count += 1
        else:
            self._current = signal
            self._count = 1
        if self._count >= self._threshold:
            self._count = 0
            self._current = None
            return True
        return False

    def reset(self) -> None:
        self._current = None
        self._count = 0
