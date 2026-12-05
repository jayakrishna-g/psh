"""The built-in plugins, started, for tests that build the capability stack."""

from __future__ import annotations

import asyncio
from contextlib import AsyncExitStack
from pathlib import Path
from typing import Any

from local_runtime.plugins.api import CHATS
from local_runtime.plugins.manager import PluginManager, PluginSnapshot


def builtin_snapshot(chat_service: Any = None) -> PluginSnapshot:
    """No config and no installed packages, only what ships with the runtime."""
    manager = PluginManager(Path("/nonexistent"), discover=lambda: [])
    stack = AsyncExitStack()
    start = manager.start(stack, services={CHATS: chat_service})
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        asyncio.run(start)
    else:
        # Called from a test's event loop: start on another one.
        from concurrent.futures import ThreadPoolExecutor

        with ThreadPoolExecutor(1) as pool:
            pool.submit(asyncio.run, start).result()
    assert manager.problems == {}
    return manager.snapshot()
