from __future__ import annotations

import asyncio

import pytest
from local_runtime.event_bus.app import DuplicateEventRouterError, RuntimeEventApp
from local_runtime.event_bus.context import EventContext
from local_runtime.event_bus.dependencies import Depends
from local_runtime.event_bus.router import EventRouter
from local_runtime.schemas.events import RuntimeEvent


class FooHappened(RuntimeEvent):
    type: str = "foo.happened"
    domain: str = "foo"
    payload: str = ""


def _foo(scope_key: str | None = "s1", payload: str = "x") -> FooHappened:
    return FooHappened(scope_key=scope_key, payload=payload)


async def _drain_until(predicate, *, ticks: int = 50) -> None:
    for _ in range(ticks):
        if predicate():
            return
        await asyncio.sleep(0)


def test_event_router_registers_typed_handler() -> None:
    router = EventRouter(domain="foo")

    @router.on(FooHappened)
    async def handler(event: FooHappened) -> None: ...

    regs = router.registrations
    assert len(regs) == 1
    assert regs[0].event_type is FooHappened
    assert regs[0].handler is handler
    assert regs[0].scope is None


@pytest.mark.asyncio
async def test_include_router_is_explicit_no_import_side_effects() -> None:
    router = EventRouter(domain="foo")
    seen: list[str] = []

    @router.on(FooHappened)
    async def handler(event: FooHappened) -> None:
        seen.append(event.payload)

    app = RuntimeEventApp()
    # Defining the router + handler bound nothing to the bus.
    assert app.bus.listener_mapping() == []

    app.include_router(router)
    assert len(app.bus.listener_mapping()) == 1

    app.publish(_foo(payload="hi"))
    await _drain_until(lambda: bool(seen))
    assert seen == ["hi"]


def test_include_router_twice_raises_duplicate_error() -> None:
    router = EventRouter(domain="foo")

    @router.on(FooHappened)
    async def handler(event: FooHappened) -> None: ...

    app = RuntimeEventApp()
    app.include_router(router)
    with pytest.raises(DuplicateEventRouterError):
        app.include_router(router)


@pytest.mark.asyncio
async def test_handler_receives_event_and_injected_deps() -> None:
    router = EventRouter(domain="foo")
    captured: dict[str, object] = {}

    class Service: ...

    service = Service()

    def get_service() -> Service:  # overridden below
        raise AssertionError("provider should be overridden")

    @router.on(FooHappened)
    async def handler(
        event: FooHappened,
        ctx: EventContext,
        svc: Service = Depends(get_service),
    ) -> None:
        captured["event"] = event
        captured["ctx"] = ctx
        captured["svc"] = svc

    app = RuntimeEventApp()
    app.dependency_overrides[get_service] = lambda: service
    app.include_router(router)

    published = app.publish(_foo(payload="p"))
    await _drain_until(lambda: bool(captured))

    assert captured["event"] is published
    assert isinstance(captured["ctx"], EventContext)
    assert captured["ctx"].event is published
    assert captured["svc"] is service


@pytest.mark.asyncio
async def test_dependency_overrides_inject_test_doubles() -> None:
    router = EventRouter(domain="foo")
    got: dict[str, str] = {}

    def get_value() -> str:
        return "real"

    @router.on(FooHappened)
    async def handler(event: FooHappened, value: str = Depends(get_value)) -> None:
        got["value"] = value

    app = RuntimeEventApp()
    app.dependency_overrides[get_value] = lambda: "fake"
    app.include_router(router)

    app.publish(_foo())
    await _drain_until(lambda: bool(got))
    assert got["value"] == "fake"


def test_handler_module_imports_with_no_services_and_no_side_effects() -> None:
    # Building a router + handlers requires no app, no bus, no services, and
    # never invokes a provider.
    router = EventRouter(domain="foo")

    def get_service() -> object:
        raise AssertionError("provider must not run during registration")

    @router.on(FooHappened)
    async def handler(event: FooHappened, svc: object = Depends(get_service)) -> None: ...

    assert len(router.registrations) == 1


@pytest.mark.asyncio
async def test_sync_handler_is_supported() -> None:
    # FastAPI parity: a plain ``def`` handler must work (not `await None`).
    router = EventRouter(domain="foo")
    seen: list[str] = []

    @router.on(FooHappened)
    def handler(event: FooHappened) -> None:
        seen.append(event.payload)

    app = RuntimeEventApp()
    app.include_router(router)
    app.publish(_foo(payload="sync"))
    await _drain_until(lambda: bool(seen))
    assert seen == ["sync"]


@pytest.mark.asyncio
async def test_app_start_drains_registered_subscribers() -> None:
    router = EventRouter(domain="foo")
    seen: list[str] = []

    @router.on(FooHappened)
    async def handler(event: FooHappened) -> None:
        seen.append(event.payload)

    app = RuntimeEventApp()
    app.include_router(router)
    await app.start()  # idempotent with subscribe-time drain start
    app.publish(_foo(payload="x"))
    await _drain_until(lambda: bool(seen))
    assert seen == ["x"]
