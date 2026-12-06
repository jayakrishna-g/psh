"""Production entry points must never pretty-print exception frame locals."""

import os
import subprocess
import sys
import textwrap
from pathlib import Path

import pytest
from tests.runtime._deadlines import budget


@pytest.mark.parametrize("entrypoint", ["cli", "app"])
def test_exception_logging_leaves_event_loop_responsive(entrypoint: str, tmp_path: Path) -> None:
    script = textwrap.dedent('''
        import asyncio
        import httpx
        import structlog

        # Obtain the logger before startup, as Runtime modules do.
        logger = structlog.get_logger("regression")

        class ExpensiveLocal:
            def __repr__(self):
                # A bounded stand-in for the expensive object rendering that
                # froze the installed daemon. Do not hang the test runner.
                print("LOCAL_VALUE_WAS_RENDERED")
                return "PRIVATE_LOCAL_VALUE"

        async def exercise():
            local_object = ExpensiveLocal()
            try:
                raise ValueError("background generation failed")
            except ValueError:
                logger.error("background_failed", exc_info=True, chat_id="test-chat")
            await asyncio.sleep(0)
            if runtime_app is not None:
                async with httpx.AsyncClient(
                    transport=httpx.ASGITransport(app=runtime_app),
                    base_url="http://runtime.test",
                ) as client:
                    response = await client.get("/health")
                    assert response.status_code == 200, response.text
                    print("HEALTH_OK")
            print("EVENT_LOOP_RESPONSIVE")

        runtime_app = None
        ENTRYPOINT
        asyncio.run(exercise())
    ''')
    setup = (
        'from local_runtime.cli import commands; commands.app = lambda *a, **kw: None; commands.main([])'
        if entrypoint == "cli" else
        'from local_runtime.main import create_runtime_app; '
        'from local_runtime.settings import RuntimeSettings; '
        'runtime_app = create_runtime_app(RuntimeSettings())'
    )
    env = {key: value for key, value in os.environ.items() if not key.startswith("CAIRNLY_")}
    env.update(
        CAIRNLY_HOME=str(tmp_path),
        CAIRNLY_DATA_DIR=str(tmp_path),
        CAIRNLY_RUNTIME_HOME=str(tmp_path / "runtime"),
        CAIRNLY_LOG_DIR=str(tmp_path / "logs"),
        LOAD_INFRA_ENV="0",
    )
    result = subprocess.run(
        [sys.executable, "-c", script.replace("ENTRYPOINT", setup)],
        env=env, capture_output=True, text=True, timeout=budget(30),
    )
    output = result.stdout + result.stderr
    assert result.returncode == 0, output
    assert "LOCAL_VALUE_WAS_RENDERED" not in output
    assert "PRIVATE_LOCAL_VALUE" not in output
    assert "ValueError: background generation failed" in output
    assert "Traceback (most recent call last)" in output
    assert "chat_id=test-chat" in output
    assert "EVENT_LOOP_RESPONSIVE" in output
    if entrypoint == "app":
        assert "HEALTH_OK" in output
