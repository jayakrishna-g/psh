"""Small registry for harness-owned pydantic-ai capability providers."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any, TypeVar

from pydantic_ai.capabilities import AbstractCapability

DepsT = TypeVar("DepsT")


@dataclass(frozen=True)
class CapabilityProvider:
    name: str
    build: Callable[[Any], Sequence[AbstractCapability[Any]]]


_PROVIDERS: dict[str, CapabilityProvider] = {}


def harness_capability(
    name: str,
) -> Callable[
    [Callable[[DepsT], Sequence[AbstractCapability[Any]]]],
    Callable[[DepsT], Sequence[AbstractCapability[Any]]],
]:
    """Register a capability builder while keeping direct imports simple."""

    def decorator(
        build: Callable[[DepsT], Sequence[AbstractCapability[Any]]],
    ) -> Callable[[DepsT], Sequence[AbstractCapability[Any]]]:
        _PROVIDERS[name] = CapabilityProvider(name=name, build=build)
        return build

    return decorator


def get_harness_capability(name: str) -> CapabilityProvider:
    return _PROVIDERS[name]
