"""Lifespan composition: SDK hooks first, user hooks after, teardown reverses."""

from __future__ import annotations

from contextlib import asynccontextmanager

import pytest
from fastapi.testclient import TestClient

from cairnly_sdk.app import CairnlyService


def test_user_hooks_run_in_registration_order_teardown_reversed() -> None:
    events: list[str] = []
    app = CairnlyService(title="LifespanA", install_discovery=False)

    @app.lifespan_hook
    @asynccontextmanager
    async def first(_app):  # type: ignore[no-untyped-def]
        events.append("first:start")
        yield
        events.append("first:stop")

    @app.lifespan_hook
    @asynccontextmanager
    async def second(_app):  # type: ignore[no-untyped-def]
        events.append("second:start")
        yield
        events.append("second:stop")

    with TestClient(app):
        events.append("ready")

    assert events == [
        "first:start",
        "second:start",
        "ready",
        "second:stop",
        "first:stop",
    ]


def test_user_hook_failure_propagates() -> None:
    app = CairnlyService(title="LifespanB", install_discovery=False)

    @app.lifespan_hook
    @asynccontextmanager
    async def boom(_app):  # type: ignore[no-untyped-def]
        raise RuntimeError("startup-fail")
        yield  # noqa: unreachable

    with pytest.raises(RuntimeError, match="startup-fail"):
        with TestClient(app):
            pass


def test_add_lifespan_hook_method_form() -> None:
    events: list[str] = []
    app = CairnlyService(title="LifespanC", install_discovery=False)

    @asynccontextmanager
    async def hook(_app):  # type: ignore[no-untyped-def]
        events.append("up")
        yield
        events.append("down")

    app.add_lifespan_hook(hook)

    with TestClient(app):
        events.append("ready")

    assert events == ["up", "ready", "down"]


def test_user_lifespan_kwarg_runs_after_user_hooks() -> None:
    events: list[str] = []

    @asynccontextmanager
    async def user_lifespan(_app):  # type: ignore[no-untyped-def]
        events.append("user-lifespan:start")
        yield
        events.append("user-lifespan:stop")

    app = CairnlyService(title="LifespanD", install_discovery=False, lifespan=user_lifespan)

    @app.lifespan_hook
    @asynccontextmanager
    async def hook(_app):  # type: ignore[no-untyped-def]
        events.append("hook:start")
        yield
        events.append("hook:stop")

    with TestClient(app):
        events.append("ready")

    assert events == [
        "hook:start",
        "user-lifespan:start",
        "ready",
        "user-lifespan:stop",
        "hook:stop",
    ]
