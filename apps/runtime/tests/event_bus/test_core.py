from __future__ import annotations

import asyncio

import local_runtime.event_bus.core as bus_module
import pytest
from local_runtime.event_bus.core import RuntimeEventBus
from local_runtime.schemas.events import RuntimeEvent


class ExampleEvent(RuntimeEvent):
    type: str = "example"
    domain: str = "example.domain"


@pytest.mark.asyncio
async def test_close_awaits_detached_handlers_and_prevents_new_drains() -> None:
    bus = RuntimeEventBus[ExampleEvent]()
    started = asyncio.Event()
    cleaned = asyncio.Event()

    async def handler(_event):
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            await asyncio.sleep(0)
            cleaned.set()

    subscription = bus.subscribe_async(handler)
    bus._publish(_event())
    await started.wait()
    subscription.dispose()
    await bus.close()
    assert cleaned.is_set()
    with pytest.raises(RuntimeError, match="closed"):
        bus.subscribe_async(handler)


def _event(scope_key: str | None = "scope_1") -> ExampleEvent:
    return ExampleEvent(scope_key=scope_key)


def test_publish_assigns_per_scope_sequences_and_latest_snapshot() -> None:
    bus = RuntimeEventBus[ExampleEvent]()

    first = bus._publish(_event("scope_1"))
    second = bus._publish(_event("scope_1"))
    other_scope = bus._publish(_event("scope_2"))

    assert first.sequence == 1
    assert second.sequence == 2
    assert other_scope.sequence == 1
    assert bus.latest("example.domain", "scope_1") is second
    assert bus.latest("example.domain", "scope_2") is other_scope


def test_on_decorator_filters_by_domain_and_scope() -> None:
    bus = RuntimeEventBus[ExampleEvent]()
    seen: list[tuple[str, int]] = []

    @bus.on(domain="example.domain", scope="scope_1")
    def _subscriber(event: ExampleEvent) -> None:
        seen.append((event.scope_key or "", event.sequence))

    bus._publish(_event("scope_1"))
    bus._publish(_event("scope_2"))

    assert seen == [("scope_1", 1)]
    assert hasattr(_subscriber, "__runtime_event_subscription__")


def test_listener_mapping_tracks_subscribers_until_dispose() -> None:
    bus = RuntimeEventBus[ExampleEvent]()

    @bus.on(domain="example.domain", scope="scope_1")
    def _subscriber(event: ExampleEvent) -> None:
        pass

    mapping = bus.listener_mapping()

    assert len(mapping) == 1
    assert mapping[0]["domain"] == "example.domain"
    assert mapping[0]["scope"] == "scope_1"
    assert mapping[0]["kind"] == "sync"
    assert str(mapping[0]["qualified_name"]).endswith("._subscriber")
    assert "example.domain/scope_1" in bus.format_listeners()

    bus.dispose(_subscriber.__runtime_event_subscription__)

    assert bus.listener_mapping() == []


def test_subscription_dispose_stops_sync_fanout() -> None:
    bus = RuntimeEventBus[ExampleEvent]()
    seen: list[int] = []

    subscription = bus.subscribe_sync(lambda event: seen.append(event.sequence))
    bus._publish(_event("scope_1"))
    bus.dispose(subscription)
    bus._publish(_event("scope_1"))

    assert seen == [1]


@pytest.mark.asyncio
async def test_async_subscriber_runs_on_publish() -> None:
    bus = RuntimeEventBus[ExampleEvent]()
    seen: list[int] = []

    @bus.on()
    async def _subscriber(event: ExampleEvent) -> None:
        seen.append(event.sequence)

    bus._publish(_event("scope_1"))
    await asyncio.sleep(0)

    assert seen == [1]


def test_sync_subscriber_failures_are_isolated_and_logged(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bus = RuntimeEventBus[ExampleEvent]()
    captured: dict[str, object] = {}
    seen: list[int] = []

    def _capture_warning(*args: object, **kwargs: object) -> None:
        captured["message"] = args[0]
        captured["exc_info"] = kwargs["exc_info"]
        captured["sequence"] = kwargs["sequence"]

    monkeypatch.setattr(bus_module.logger, "warning", _capture_warning)

    @bus.on()
    def _bad_subscriber(event: ExampleEvent) -> None:
        raise ValueError("boom")

    @bus.on()
    def _good_subscriber(event: ExampleEvent) -> None:
        seen.append(event.sequence)

    bus._publish(_event("scope_1"))

    assert seen == [1]
    assert captured["message"] == "Runtime event subscriber failed"
    assert captured["sequence"] == 1
    exc_info = captured["exc_info"]
    assert isinstance(exc_info, tuple)
    assert exc_info[0] is ValueError
    assert isinstance(exc_info[1], ValueError)


@pytest.mark.asyncio
async def test_async_subscriber_failures_are_isolated_and_logged(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bus = RuntimeEventBus[ExampleEvent]()
    captured: dict[str, object] = {}
    seen: list[int] = []

    def _capture_warning(*args: object, **kwargs: object) -> None:
        captured["message"] = args[0]
        captured["exc_info"] = kwargs["exc_info"]
        captured["sequence"] = kwargs["sequence"]

    monkeypatch.setattr(bus_module.logger, "warning", _capture_warning)

    @bus.on()
    async def _bad_subscriber(event: ExampleEvent) -> None:
        raise ValueError("async boom")

    @bus.on()
    async def _good_subscriber(event: ExampleEvent) -> None:
        seen.append(event.sequence)

    bus._publish(_event("scope_1"))
    await asyncio.sleep(0)

    assert seen == [1]
    assert captured["message"] == "Runtime async event subscriber failed"
    assert captured["sequence"] == 1
    exc_info = captured["exc_info"]
    assert isinstance(exc_info, tuple)
    assert exc_info[0] is ValueError


def test_runtime_event_bus_keeps_publish_private() -> None:
    bus = RuntimeEventBus[ExampleEvent]()

    assert not hasattr(bus, "publish")


# ── determinism guarantees the RxPY bus did not give ───────────────────────


def test_sync_fanout_is_ordered_and_synchronous() -> None:
    bus = RuntimeEventBus[ExampleEvent]()
    order: list[int] = []

    for index in range(3):
        bus.subscribe_sync(lambda event, i=index: order.append(i))

    bus._publish(_event("scope_1"))

    # Every sync subscriber ran, in registration order, before _publish returned
    # (no await, no scheduler hop).
    assert order == [0, 1, 2]


def test_handler_list_snapshotted_during_publish() -> None:
    bus = RuntimeEventBus[ExampleEvent]()
    late_seen: list[int] = []
    added = {"done": False}

    def _adder(event: ExampleEvent) -> None:
        if not added["done"]:
            added["done"] = True
            bus.subscribe_sync(lambda e: late_seen.append(e.sequence))

    bus.subscribe_sync(_adder)

    # Subscribing mid-fan-out must not corrupt iteration nor deliver the
    # in-flight event to the just-added subscriber.
    bus._publish(_event("scope_1"))
    assert late_seen == []

    bus._publish(_event("scope_1"))
    assert late_seen == [2]


def test_exception_in_one_sync_subscriber_does_not_reorder_or_drop_others(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bus = RuntimeEventBus[ExampleEvent]()
    monkeypatch.setattr(bus_module.logger, "warning", lambda *a, **k: None)
    order: list[str] = []

    def _bad(event: ExampleEvent) -> None:
        raise ValueError("boom")

    bus.subscribe_sync(lambda e: order.append("a"))
    bus.subscribe_sync(_bad)
    bus.subscribe_sync(lambda e: order.append("c"))

    bus._publish(_event("scope_1"))

    assert order == ["a", "c"]


def test_latest_snapshot_set_before_fanout() -> None:
    bus = RuntimeEventBus[ExampleEvent]()
    seen_latest: list[int] = []

    def _check(event: ExampleEvent) -> None:
        snap = bus.latest("example.domain", "scope_1")
        seen_latest.append(snap.sequence if snap is not None else -1)

    bus.subscribe_sync(_check)
    bus._publish(_event("scope_1"))

    assert seen_latest == [1]


@pytest.mark.asyncio
async def test_async_subscriber_uses_owned_queue_not_detached_task(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bus = RuntimeEventBus[ExampleEvent]()
    seen: list[int] = []
    created = {"count": 0}

    loop = asyncio.get_running_loop()
    real_create_task = loop.create_task

    def _counting_create_task(coro, *args, **kwargs):
        created["count"] += 1
        return real_create_task(coro, *args, **kwargs)

    monkeypatch.setattr(loop, "create_task", _counting_create_task)

    @bus.on()
    async def _subscriber(event: ExampleEvent) -> None:
        seen.append(event.sequence)

    for _ in range(5):
        bus._publish(_event("scope_1"))

    # Measured before any await: one drain task for the subscriber, not one
    # task per event.
    assert created["count"] == 1

    for _ in range(50):
        if len(seen) == 5:
            break
        await asyncio.sleep(0)

    assert seen == [1, 2, 3, 4, 5]


@pytest.mark.asyncio
async def test_async_subscriber_queue_overflow_disables_subscriber_and_logs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    warnings: list[str] = []
    monkeypatch.setattr(
        bus_module.logger, "warning", lambda message, **k: warnings.append(message)
    )
    bus = RuntimeEventBus[ExampleEvent](async_queue_size=1)
    gate = asyncio.Event()

    @bus.on()
    async def _slow(event: ExampleEvent) -> None:
        await gate.wait()

    bus._publish(_event("scope_1"))  # item 1 -> drain task created
    await asyncio.sleep(0)  # drain takes item 1, blocks on gate; queue empties
    bus._publish(_event("scope_1"))  # item 2 -> queue (size 1) full
    bus._publish(_event("scope_1"))  # item 3 -> QueueFull -> disable + log

    assert any("overflow" in message for message in warnings)
    assert bus.listener_mapping() == []
    gate.set()


@pytest.mark.asyncio
async def test_async_subscriber_exception_isolated_and_handler_stays_registered(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    warnings: list[str] = []
    monkeypatch.setattr(
        bus_module.logger, "warning", lambda message, **k: warnings.append(message)
    )
    bus = RuntimeEventBus[ExampleEvent]()
    calls: list[int] = []

    @bus.on()
    async def _flaky(event: ExampleEvent) -> None:
        calls.append(event.sequence)
        if event.sequence == 1:
            raise ValueError("boom")

    bus._publish(_event("scope_1"))
    for _ in range(50):
        if calls == [1]:
            break
        await asyncio.sleep(0)

    assert calls == [1]
    assert bus.listener_mapping() != []
    assert any("failed" in message for message in warnings)

    bus._publish(_event("scope_1"))  # subscriber remains alive after one failure
    for _ in range(50):
        if calls == [1, 2]:
            break
        await asyncio.sleep(0)
    assert calls == [1, 2]


def test_no_reactivex_import() -> None:
    assert not hasattr(bus_module, "Subject")
    assert not hasattr(bus_module, "Observable")
    assert not hasattr(bus_module, "ops")


def test_async_subscriber_queued_without_loop_delivers_after_start_drains() -> None:
    # Subscribe + publish in a pure sync context (no running loop): the event is
    # queued, never dropped. Once a loop runs and start_drains() fires, it is
    # delivered — guards against stranded async handlers.
    bus = RuntimeEventBus[ExampleEvent]()
    seen: list[int] = []

    @bus.on()
    async def _subscriber(event: ExampleEvent) -> None:
        seen.append(event.sequence)

    bus._publish(_event("scope_1"))  # no running loop -> queued, not yet drained
    assert seen == []

    async def _run() -> None:
        bus.start_drains()
        for _ in range(50):
            if seen:
                break
            await asyncio.sleep(0)

    asyncio.run(_run())
    assert seen == [1]
