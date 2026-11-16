"""Pin the event dependency resolver's boundary: unsupported shapes fail loud."""

from __future__ import annotations

import pytest
from fastapi import Request
from local_runtime.event_bus.context import EventContext
from local_runtime.event_bus.dependencies import (
    Depends,
    EventHandlerReturnError,
    UnsupportedEventDependencyError,
    resolve_and_call,
)
from local_runtime.event_bus.ports import SystemClock
from local_runtime.schemas.events import RuntimeEvent


class Evt(RuntimeEvent):
    type: str = "lim"
    domain: str = "lim"


def _cf(event: RuntimeEvent) -> EventContext:
    return EventContext(event=event, clock=SystemClock(), logger=None)


@pytest.mark.asyncio
async def test_generator_dependency_fails_loudly() -> None:
    def gen_provider():
        yield 1

    async def handler(event: Evt, dep: int = Depends(gen_provider)) -> None: ...

    with pytest.raises(UnsupportedEventDependencyError):
        await resolve_and_call(handler, Evt(), context_factory=_cf, overrides={})


@pytest.mark.asyncio
async def test_async_generator_dependency_fails_loudly() -> None:
    async def agen_provider():
        yield 1

    async def handler(event: Evt, dep: int = Depends(agen_provider)) -> None: ...

    with pytest.raises(UnsupportedEventDependencyError):
        await resolve_and_call(handler, Evt(), context_factory=_cf, overrides={})


@pytest.mark.asyncio
async def test_class_callable_dependency_fails_loudly() -> None:
    class ServiceProvider:
        def __init__(self) -> None: ...

    async def handler(event: Evt, dep: ServiceProvider = Depends(ServiceProvider)) -> None: ...

    with pytest.raises(UnsupportedEventDependencyError):
        await resolve_and_call(handler, Evt(), context_factory=_cf, overrides={})


@pytest.mark.asyncio
async def test_request_typed_param_fails_loudly() -> None:
    async def handler(event: Evt, request: Request) -> None: ...

    with pytest.raises(UnsupportedEventDependencyError):
        await resolve_and_call(handler, Evt(), context_factory=_cf, overrides={})


@pytest.mark.asyncio
async def test_unknown_param_shape_fails_loudly() -> None:
    async def handler(event: Evt, mystery: int) -> None: ...

    with pytest.raises(UnsupportedEventDependencyError):
        await resolve_and_call(handler, Evt(), context_factory=_cf, overrides={})


@pytest.mark.asyncio
async def test_handler_returning_non_none_is_flagged() -> None:
    async def handler(event: Evt) -> None:
        return "oops"

    with pytest.raises(EventHandlerReturnError):
        await resolve_and_call(handler, Evt(), context_factory=_cf, overrides={})


@pytest.mark.asyncio
async def test_sync_handler_is_invoked() -> None:
    seen: list[str] = []

    def handler(event: Evt) -> None:  # sync handler — FastAPI parity
        seen.append(event.type)

    await resolve_and_call(handler, Evt(), context_factory=_cf, overrides={})
    assert seen == ["lim"]


@pytest.mark.asyncio
async def test_sync_handler_returning_non_none_is_flagged() -> None:
    def handler(event: Evt) -> None:
        return "oops"

    with pytest.raises(EventHandlerReturnError):
        await resolve_and_call(handler, Evt(), context_factory=_cf, overrides={})
