"""Optional real SDK/vendor interoperability; deterministic client tests always run."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from acp.schema import RequestPermissionResponse
from local_runtime.acp import AcpClient, AcpHarnessConfig

FIXTURES = Path(__file__).parent / "fixtures"
TS_SDK = os.environ.get("CAIRNLY_ACP_TS_SDK")
QODER = os.environ.get("CAIRNLY_ACP_QODER_BIN")


@pytest.mark.skipif(
    not TS_SDK or not shutil.which("node"), reason="Set CAIRNLY_ACP_TS_SDK to the SDK JS entrypoint"
)
@pytest.mark.parametrize("choice", [None, "ts-allow", "ts-deny"])
@pytest.mark.asyncio
async def test_python_client_interoperates_with_the_typescript_sdk(
    tmp_path: Path, choice: str | None
) -> None:
    updates = []

    async def receive(notice):
        updates.append(notice)

    async def permission(request):
        return RequestPermissionResponse.model_validate(
            {
                "outcome": {"outcome": "selected", "optionId": choice},
            }
        )

    config = AcpHarnessConfig(
        name="typescript-sdk",
        command=shutil.which("node"),
        args=(str(FIXTURES / "typescript_agent.mjs"), TS_SDK),
    )
    async with AcpClient(
        config, on_update=receive, on_permission=permission if choice else None
    ) as client:
        assert client.initialize_result.agent_info.name == "typescript-test-agent"
        session = await client.new_session(tmp_path)
        result = await client.prompt(session.session_id, "cross SDK")
        assert result.stop_reason == "end_turn"
    assert [notice.update.session_update for notice in updates] == [
        "tool_call",
        "tool_call_update",
        "agent_message_chunk",
    ]
    assert updates[0].update.raw_input == {"command": "echo example"}
    assert updates[1].update.tool_call_id == "ts-tool"
    assert updates[1].update.raw_output == {"choice": choice}
    assert updates[1].update.status == ("completed" if choice == "ts-allow" else "failed")
    assert updates[2].update.content.text == "TS: cross SDK"


@pytest.mark.skipif(not QODER, reason="Set CAIRNLY_ACP_QODER_BIN to an installed Qoder executable")
@pytest.mark.parametrize("action", ["probe", "prompt"])
def test_qoder_protocol_and_authentication_boundary(tmp_path: Path, action: str) -> None:
    command = [
        sys.executable,
        "-m",
        "local_runtime.acp",
        action,
        "--command",
        QODER,
        "--arg=--acp",
        # Without a preset, Qoder's own variables pass only when named.
        "--inherit-env=QODER_CONFIG_DIR",
        "--inherit-env=QODER_PERSONAL_ACCESS_TOKEN",
        "--inherit-env=NO_BROWSER",
        "--cwd",
        str(tmp_path),
    ]
    if action == "prompt":
        command.extend(["--text", "Reply ACP_READY without using tools."])
    result = subprocess.run(
        command,
        capture_output=True,
        text=True,
        timeout=45,
        env={
            **os.environ,
            "QODER_CONFIG_DIR": str(tmp_path / "isolated-qoder-profile"),
            "NO_BROWSER": "1",
            "PYTHONPATH": str(Path(__file__).resolve().parents[2]),
            # Deliberately do not borrow an ambient user token for this auth-boundary test.
            "QODER_PERSONAL_ACCESS_TOKEN": "",
        },
    )
    frames = [json.loads(line) for line in result.stdout.splitlines()]
    assert frames[0]["result"]["protocolVersion"] == 1
    assert frames[0]["result"]["agentInfo"]["name"] == "qoder-cli"
    if action == "probe":
        assert result.returncode == 0, result.stderr
        assert [frame["type"] for frame in frames] == ["initialized"]
    else:
        assert result.returncode == 1
        error = json.loads(result.stderr.strip())
        assert error["type"] == "error"
        assert "authentication" in error["message"].lower()
