from __future__ import annotations

import asyncio
import shutil
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
import cairnly_runtime.harbor as harbor_adapter
from cairnly_runtime import CairnlyHarborAgent
from cairnly_runtime.types import PromptResult, ToolPermissionRequest


class _FakeEnvironment:
    def __init__(self, remote_workspace: Path, *, workdir: str | None = None) -> None:
        self.remote_workspace = remote_workspace
        self.environment_name = "tiny-task"
        self.task_env_config = SimpleNamespace(workdir=workdir)
        self.downloads: list[tuple[str, Path]] = []
        self.uploads: list[tuple[Path, str]] = []
        self.exec_commands: list[str] = []

    async def download_dir(self, source_dir: str, target_dir: Path) -> None:
        self.downloads.append((source_dir, target_dir))
        shutil.copytree(self.remote_workspace, target_dir, dirs_exist_ok=True)

    async def upload_dir(self, source_dir: Path, target_dir: str) -> None:
        self.uploads.append((source_dir, target_dir))
        shutil.copytree(source_dir, self.remote_workspace, dirs_exist_ok=True)

    async def exec(self, command: str):
        self.exec_commands.append(command)
        return SimpleNamespace(stdout=str(self.remote_workspace), stderr="", return_code=0)


class _FakeCairnlyAgent:
    def __init__(self) -> None:
        self.prompts: list[str] = []
        self.timeouts: list[float | None] = []
        self.closed = False
        self.close_forces: list[bool] = []
        self.cancel_prompt = False

    async def aprompt(self, prompt: str, *, timeout: float | None):
        self.prompts.append(prompt)
        self.timeouts.append(timeout)
        Path(self.workspace, "answer.txt").write_text("done\n", encoding="utf-8")
        if self.cancel_prompt:
            raise asyncio.CancelledError
        return PromptResult(
            text="done",
            chat_id="chat-1",
            events=[{"type": "text_delta", "text": "done"}],
            usage={"input_tokens": 10, "cached_tokens": 2, "output_tokens": 4},
            committed_message_id="assistant-1",
            user_message_id="user-1",
        )

    def close(self, *, force: bool = False) -> None:
        self.close_forces.append(force)
        self.closed = True

    async def aclose(self, *, force: bool = False) -> None:
        self.close_forces.append(force)
        self.closed = True


def test_harbor_agent_downloads_runs_uploads_and_populates_context(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    remote = tmp_path / "remote"
    remote.mkdir()
    (remote / "task.txt").write_text("hello\n", encoding="utf-8")
    fake_agent = _FakeCairnlyAgent()
    cairnly_calls: list[dict[str, Any]] = []

    def fake_cairnly(**kwargs: Any) -> _FakeCairnlyAgent:
        cairnly_calls.append(kwargs)
        fake_agent.workspace = Path(kwargs["workspace"])
        return fake_agent

    monkeypatch.setattr(harbor_adapter, "cairnly", fake_cairnly)

    env = _FakeEnvironment(remote, workdir="/workspace")
    context = SimpleNamespace(metadata={"trial": "trial-1"})
    agent = CairnlyHarborAgent(
        logs_dir=tmp_path / "logs",
        model_name="openai/gpt-test",
        extra_env={},
        api_key="cairnly_sk_test.secret",
    )

    import asyncio

    asyncio.run(agent.setup(env))

    assert env.downloads == [("/workspace", fake_agent.workspace)]
    assert env.uploads == []
    assert fake_agent.prompts == []
    assert cairnly_calls[0]["mode"] == "full_access"
    assert cairnly_calls[0]["model"] == "openai/gpt-test"
    assert cairnly_calls[0]["api_key"] == "cairnly_sk_test.secret"
    assert "session_token" not in cairnly_calls[0]
    assert "Harbor external agent" in cairnly_calls[0]["instructions"]
    decision = cairnly_calls[0]["permission_callback"](
        ToolPermissionRequest(
            request_id="approval-1",
            tool_call_id="call-1",
            tool_name="write_file",
        )
    )
    assert decision.approved is True

    asyncio.run(agent.run("solve it", env, context))

    assert env.uploads == [(fake_agent.workspace, "/workspace")]
    assert (remote / "answer.txt").read_text(encoding="utf-8") == "done\n"
    assert fake_agent.prompts == ["solve it"]
    assert fake_agent.timeouts == [None]
    assert fake_agent.closed is True
    assert fake_agent.workspace.exists() is False
    assert context.n_input_tokens == 10
    assert context.n_cache_tokens == 2
    assert context.n_output_tokens == 4
    assert context.metadata["trial"] == "trial-1"
    assert context.metadata["cairnly_runtime"]["chat_id"] == "chat-1"
    assert context.metadata["cairnly_runtime"]["remote_workspace"] == "/workspace"


def test_harbor_agent_falls_back_to_pwd_when_workdir_is_missing(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    remote = tmp_path / "remote"
    remote.mkdir()
    fake_agent = _FakeCairnlyAgent()

    def fake_cairnly(**kwargs: Any) -> _FakeCairnlyAgent:
        fake_agent.workspace = Path(kwargs["workspace"])
        return fake_agent

    monkeypatch.setattr(harbor_adapter, "cairnly", fake_cairnly)

    env = _FakeEnvironment(remote, workdir=None)
    agent = CairnlyHarborAgent(
        logs_dir=tmp_path / "logs",
        model_name="openai/gpt-test",
        api_key="cairnly_sk_test.secret",
    )

    import asyncio

    asyncio.run(agent.setup(env))

    assert env.exec_commands == ["pwd"]
    assert env.downloads[0][0] == str(remote)

    asyncio.run(agent.run("solve it", env, SimpleNamespace(metadata=None)))
    assert env.exec_commands == ["pwd"]


def test_harbor_agent_can_disable_auto_approval(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    remote = tmp_path / "remote"
    remote.mkdir()
    fake_agent = _FakeCairnlyAgent()
    cairnly_calls: list[dict[str, Any]] = []

    def fake_cairnly(**kwargs: Any) -> _FakeCairnlyAgent:
        cairnly_calls.append(kwargs)
        fake_agent.workspace = Path(kwargs["workspace"])
        return fake_agent

    monkeypatch.setattr(harbor_adapter, "cairnly", fake_cairnly)

    env = _FakeEnvironment(remote, workdir="/workspace")
    agent = CairnlyHarborAgent(
        logs_dir=tmp_path / "logs",
        model_name="openai/gpt-test",
        api_key="cairnly_sk_test.secret",
        auto_approve=False,
    )

    import asyncio

    asyncio.run(agent.setup(env))

    decision = cairnly_calls[0]["permission_callback"](
        ToolPermissionRequest(
            request_id="approval-1",
            tool_call_id="call-1",
            tool_name="execute",
        )
    )
    assert decision.approved is False
    assert "auto-approval disabled" in (decision.message or "")

    asyncio.run(agent.run("solve it", env, SimpleNamespace(metadata=None)))


def test_harbor_agent_can_pass_explicit_prompt_timeout(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    remote = tmp_path / "remote"
    remote.mkdir()
    fake_agent = _FakeCairnlyAgent()

    def fake_cairnly(**kwargs: Any) -> _FakeCairnlyAgent:
        fake_agent.workspace = Path(kwargs["workspace"])
        return fake_agent

    monkeypatch.setattr(harbor_adapter, "cairnly", fake_cairnly)

    env = _FakeEnvironment(remote, workdir="/workspace")
    agent = CairnlyHarborAgent(
        logs_dir=tmp_path / "logs",
        model_name="openai/gpt-test",
        api_key="cairnly_sk_test.secret",
        prompt_timeout_seconds=30,
    )

    import asyncio

    asyncio.run(agent.setup(env))
    asyncio.run(agent.run("solve it", env, SimpleNamespace(metadata=None)))

    assert fake_agent.timeouts == [30]


def test_harbor_agent_force_closes_on_cancelled_prompt_and_syncs_back(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    remote = tmp_path / "remote"
    remote.mkdir()
    fake_agent = _FakeCairnlyAgent()
    fake_agent.cancel_prompt = True

    def fake_cairnly(**kwargs: Any) -> _FakeCairnlyAgent:
        fake_agent.workspace = Path(kwargs["workspace"])
        return fake_agent

    monkeypatch.setattr(harbor_adapter, "cairnly", fake_cairnly)

    env = _FakeEnvironment(remote, workdir="/workspace")
    agent = CairnlyHarborAgent(
        logs_dir=tmp_path / "logs",
        model_name="openai/gpt-test",
        api_key="cairnly_sk_test.secret",
    )

    asyncio.run(agent.setup(env))
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(agent.run("solve it", env, SimpleNamespace(metadata=None)))

    assert fake_agent.prompts == ["solve it"]
    assert fake_agent.close_forces == [True]
    assert env.uploads == [(fake_agent.workspace, "/workspace")]
    assert (remote / "answer.txt").read_text(encoding="utf-8") == "done\n"
    assert fake_agent.workspace.exists() is False
