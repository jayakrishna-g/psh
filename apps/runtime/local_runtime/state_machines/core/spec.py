"""Declarative transition spec primitives."""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from enum import Enum


@dataclass(frozen=True)
class TransitionSpec[StateT: Enum, EventT: Enum]:
    event: EventT
    sources: tuple[StateT, ...]
    target: StateT
    description: str


def edge[EventT: Enum, StateT: Enum](
    event: EventT,
    *,
    sources: Iterable[StateT],
    target: StateT,
    description: str,
) -> TransitionSpec[StateT, EventT]:
    return TransitionSpec(
        event=event,
        sources=tuple(sources),
        target=target,
        description=description,
    )
