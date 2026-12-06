"""Lifespan composition over ``AsyncExitStack``.

SDK hooks (discovery setup, auth init) run before user hooks; teardown reverses
automatically. Failures propagate -- startup crashes should be loud.
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Awaitable, Callable, Sequence  # noqa: F401
from contextlib import AsyncExitStack, asynccontextmanager
from typing import TYPE_CHECKING

from fastapi import FastAPI

if TYPE_CHECKING:
    from contextlib import AbstractAsyncContextManager

LifespanHook = Callable[[FastAPI], "AbstractAsyncContextManager[None]"]


def compose(
    sdk_hooks: Sequence[LifespanHook],
    user_hooks: Sequence[LifespanHook],
    user_lifespan: Callable[[FastAPI], AbstractAsyncContextManager[None]] | None = None,
) -> Callable[[FastAPI], AbstractAsyncContextManager[None]]:
    """Build a single FastAPI ``lifespan=`` from ordered hook lists.

    ``user_lifespan`` is the optional caller-supplied ``lifespan=`` kwarg; it
    runs after all user hooks have entered.
    """

    @asynccontextmanager
    async def _lifespan(app: FastAPI) -> AsyncIterator[None]:
        async with AsyncExitStack() as stack:
            for hook in sdk_hooks:
                await stack.enter_async_context(hook(app))
            for hook in user_hooks:
                await stack.enter_async_context(hook(app))
            if user_lifespan is not None:
                await stack.enter_async_context(user_lifespan(app))
            yield

    return _lifespan


@asynccontextmanager
async def discovery_setup_hook(app: FastAPI) -> AsyncIterator[None]:
    """Initialize the default ``ServiceLocator`` from ``REGISTRY_URL`` env."""
    from cairnly_sdk.discovery import ServiceLocator, get_default_locator, set_default_locator
    from cairnly_sdk.registry._http import _bootstrap_registry_url

    locator = get_default_locator()
    if locator is None:  # pragma: no cover - defensive; default builder is lazy
        locator = ServiceLocator(_bootstrap_registry_url())
        set_default_locator(locator)
    app.state.locator = locator
    try:
        yield
    finally:
        await locator.close()


__all__ = ["LifespanHook", "compose", "discovery_setup_hook"]
