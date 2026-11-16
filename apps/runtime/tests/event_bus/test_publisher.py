from __future__ import annotations

import asyncio

import pytest
from local_runtime.event_bus.app import RuntimeEventApp
from local_runtime.event_bus.publisher import DomainPublisher
from local_runtime.event_bus.router import EventRouter
from local_runtime.schemas.events import RuntimeEvent


class WidgetChanged(RuntimeEvent):
    type: str = "widget.changed"
    domain: str = "widget"
    widget_id: str = ""


class WidgetPublisher(DomainPublisher):
    def changed(self, *, widget_id: str) -> WidgetChanged:
        return self._emit(WidgetChanged(scope_key=widget_id, widget_id=widget_id))


def test_domain_publisher_assigns_correct_domain_and_scope() -> None:
    app = RuntimeEventApp()
    publisher = WidgetPublisher(app)

    published = publisher.changed(widget_id="w1")

    assert published.domain == "widget"
    assert published.type == "widget.changed"
    assert published.scope_key == "w1"
    assert published.sequence == 1
    assert app.bus.latest("widget", "w1") is published


def test_app_publish_is_only_public_surface() -> None:
    app = RuntimeEventApp()
    assert hasattr(app, "publish")
    # The bus keeps its publish boundary private; nobody outside event_bus/
    # should call it directly — publishers go through app.publish.
    assert not hasattr(app.bus, "publish")
    assert hasattr(app.bus, "_publish")


@pytest.mark.asyncio
async def test_extension_can_define_domain_without_touching_core_bus() -> None:
    app = RuntimeEventApp()
    seen: list[str] = []

    router = EventRouter(domain="widget")

    @router.on(WidgetChanged)
    async def on_changed(event: WidgetChanged) -> None:
        seen.append(event.widget_id)

    app.include_router(router)
    publisher = WidgetPublisher(app)

    # A whole new domain works through router + publisher + include_router
    # alone — no bus._publish, no core edits.
    publisher.changed(widget_id="w42")
    for _ in range(50):
        if seen:
            break
        await asyncio.sleep(0)
    assert seen == ["w42"]
