"""1B.2 — HysteresisCounter: debounce flap (the headline determinism test)."""

from __future__ import annotations

import pytest
from local_runtime.network.hysteresis import HysteresisCounter


def test_single_signal_below_threshold_does_not_trip() -> None:
    c = HysteresisCounter(threshold=3)
    assert c.record("slow") is False


def test_trips_on_nth_consecutive() -> None:
    c = HysteresisCounter(threshold=3)
    assert c.record("slow") is False
    assert c.record("slow") is False
    assert c.record("slow") is True  # the 3rd consecutive trips


def test_counter_resets_on_opposite_signal() -> None:
    c = HysteresisCounter(threshold=3)
    c.record("slow")
    c.record("slow")
    assert c.record("ok") is False  # opposite resets the run
    assert c.record("slow") is False
    assert c.record("slow") is False
    assert c.record("slow") is True  # needs a fresh 3


def test_flap_does_not_trip() -> None:
    c = HysteresisCounter(threshold=3)
    tripped = [c.record("slow" if i % 2 == 0 else "ok") for i in range(20)]
    assert not any(tripped)  # alternating signals never trip


def test_threshold_one_trips_immediately() -> None:
    c = HysteresisCounter(threshold=1)
    assert c.record("down") is True


def test_invalid_threshold_rejected() -> None:
    with pytest.raises(ValueError):
        HysteresisCounter(threshold=0)
