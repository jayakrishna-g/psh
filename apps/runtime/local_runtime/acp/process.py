"""Process ownership for ACP stdio, independent from chat/model execution."""

from __future__ import annotations

import asyncio
import contextlib

from local_runtime.acp.config import AcpHarnessConfig
from local_runtime.harness.process_lifecycle import PROCESS_TREE


class AcpProcess:
    """Reserve stdout for ACP and drain stderr without accumulating diagnostics."""

    def __init__(self, config: AcpHarnessConfig) -> None:
        self.config = config
        self.process: asyncio.subprocess.Process | None = None
        self._owner = None
        self._stderr_task: asyncio.Task[None] | None = None

    async def start(self) -> asyncio.subprocess.Process:
        self.process = await asyncio.create_subprocess_exec(
            self.config.command,
            *self.config.args,
            cwd=self.config.cwd,
            env=self.config.process_environment(),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            **PROCESS_TREE.spawn_kwargs(owned=True),
        )
        try:
            self._owner = PROCESS_TREE.own(self.process)
            self._stderr_task = asyncio.create_task(self._drain_stderr(), name="acp-stderr")
        except BaseException:
            await self.close()
            raise
        return self.process

    @property
    def alive(self) -> bool:
        """False once the agent exits or closes stdout, which ends its ACP stream."""
        process = self.process
        return (
            process is not None
            and process.returncode is None
            and process.stdout is not None
            and not process.stdout.at_eof()
        )

    async def _drain_stderr(self) -> None:
        assert self.process is not None and self.process.stderr is not None
        while await self.process.stderr.read(8192):
            pass

    async def close(self) -> None:
        process, self.process = self.process, None
        if process is None:
            return
        try:
            if process.stdin is not None:
                process.stdin.close()
            # Stop the owned tree even if its root already exited with children alive.
            await PROCESS_TREE.stop_async(process, grace_seconds=0.15, owner=self._owner)
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(process.wait(), self.config.shutdown_timeout)
        finally:
            PROCESS_TREE.release(self._owner)
            if self._stderr_task is not None:
                self._stderr_task.cancel()
                await asyncio.gather(self._stderr_task, return_exceptions=True)
