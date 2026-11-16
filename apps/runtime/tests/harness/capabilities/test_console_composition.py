"""Real composed-agent file operations and bundled rg shell access."""

from __future__ import annotations

import asyncio
import json
import os
import shutil
from pathlib import Path
from types import SimpleNamespace

import pytest
from local_runtime.harness import bundled_bin, child_env
from local_runtime.harness.backend import SandboxedLocalBackend
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.factory import build_backend, build_capabilities
from local_runtime.prompts.system_prompt import (
    compose_system_prompt_parts,
    render_identity_prompt,
    render_mode_prompt,
)
from pydantic_ai import Agent, DeferredToolRequests, DeferredToolResults
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from pydantic_ai.models.test import TestModel


@pytest.fixture
def packaged_rg(tmp_path, monkeypatch):
    source = bundled_bin.bundled_script(bundled_bin.script_names("rg", os.name))
    assert source is not None, "the Runtime test environment must install its rg wheel"
    package = tmp_path / "packaged runtime 环境" / "bin"
    package.mkdir(parents=True)
    binary = package / ("rg.exe" if os.name == "nt" else "rg")
    shutil.copy2(source, binary)
    interpreter = package / ("python.exe" if os.name == "nt" else "python")
    interpreter.write_bytes(b"runtime interpreter must stay off shell PATH")
    monkeypatch.setattr(bundled_bin, "sys", SimpleNamespace(executable=str(interpreter)))
    monkeypatch.setattr(child_env, "runtime_install_root", lambda: tmp_path / "runtime install")
    user_bin = tmp_path / "user bin"
    user_bin.mkdir()
    path = os.pathsep.join([str(user_bin), os.defpath])
    monkeypatch.setenv("PATH", path)
    monkeypatch.setenv("PYAPP", "1")
    return SimpleNamespace(binary=binary, interpreter=interpreter, user_bin=user_bin, path=path)


@pytest.mark.asyncio
@pytest.mark.parametrize("execution", ["foreground", "background", "sync"])
async def test_bundled_rg_runs_in_agent_shells_without_exposing_runtime_python(
    tmp_path, packaged_rg, execution,
):
    parent = dict(os.environ)
    backend = SandboxedLocalBackend(root_dir=str(tmp_path), enable_execute=True)
    try:
        if execution == "background":
            handle = await backend.async_execute_background("rg --version")
            chunks = []
            async with asyncio.timeout(10):
                while True:
                    result = backend.read_background(handle.shell_id)
                    chunks.append(result.stdout)
                    if not result.running:
                        assert result.exit_code == 0, chunks
                        break
                    await asyncio.sleep(0.01)
            output = "".join(chunks)
        else:
            result = (
                await asyncio.to_thread(backend.execute, "rg --version")
                if execution == "sync" else await backend.async_execute("rg --version")
            )
            assert result.exit_code == 0, result.output
            output = result.output
        assert "ripgrep 15.2.0" in output
        env = child_env.child_shell_env()
        resolved = shutil.which("rg", path=env["PATH"])
        assert resolved is not None
        assert Path(resolved).parent != packaged_rg.binary.parent
        assert {entry.name for entry in Path(resolved).parent.iterdir()} == {packaged_rg.binary.name}
        assert str(packaged_rg.interpreter.parent) not in env["PATH"].split(os.pathsep)
        assert env["PATH"].startswith(packaged_rg.path)
        assert dict(os.environ) == parent
    finally:
        backend.kill_all_background()


def test_shell_prefers_user_rg_and_does_not_duplicate_the_fallback(packaged_rg):
    user_rg = packaged_rg.user_bin / packaged_rg.binary.name
    shutil.copy2(packaged_rg.binary, user_rg)
    first = child_env.child_shell_env()
    second = child_env.child_shell_env(first)
    resolved = shutil.which("rg", path=first["PATH"])
    assert resolved is not None
    assert Path(resolved).samefile(user_rg)
    assert second["PATH"] == first["PATH"]


def test_published_rg_refreshes_when_the_bundled_binary_changes(packaged_rg):
    first = child_env.child_shell_env()
    published = shutil.which("rg", path=first["PATH"])
    assert published is not None
    packaged_rg.binary.write_bytes(b"replacement version")
    second = child_env.child_shell_env()
    assert shutil.which("rg", path=second["PATH"]) == published
    assert Path(published).read_bytes() == b"replacement version"


def test_missing_bundled_rg_keeps_the_original_path(packaged_rg):
    packaged_rg.binary.unlink()
    assert child_env.child_shell_env()["PATH"] == packaged_rg.path


def test_rg_publication_failure_does_not_break_shell_environment(
    packaged_rg, tmp_path, monkeypatch,
):
    blocked = tmp_path / "not a directory"
    blocked.write_bytes(b"blocked")
    monkeypatch.setattr(child_env, "runtime_install_root", lambda: blocked)
    assert child_env.child_shell_env()["PATH"] == packaged_rg.path


@pytest.mark.parametrize("script", ["rg.exe", "Scripts/rg.exe"])
def test_windows_rg_layouts_publish_only_the_executable(tmp_path, monkeypatch, script):
    package = tmp_path / "Windows runtime"
    source = package / script
    source.parent.mkdir(parents=True)
    source.write_bytes(b"Windows rg executable")
    monkeypatch.setattr(bundled_bin, "sys", SimpleNamespace(executable=str(package / "python.exe")))
    monkeypatch.setattr(child_env, "runtime_install_root", lambda: tmp_path / "install")
    monkeypatch.setattr(child_env, "os", SimpleNamespace(
        name="nt", pathsep=os.pathsep, environ=os.environ, path=os.path,
    ))
    env = child_env.child_shell_env({"PATH": str(tmp_path / "user bin")})
    published = shutil.which("rg.exe", path=env["PATH"])
    # The fixture is not a host executable; Windows discovery itself is what is tested here.
    if published is None:
        matches = [Path(entry) / "rg.exe" for entry in env["PATH"].split(os.pathsep)]
        published = next((str(path) for path in matches if path.is_file()), None)
    assert published is not None
    assert Path(published).read_bytes() == b"Windows rg executable"
    assert Path(published).parent != source.parent


def composed_agent(mode, workspace, respond):
    async def respond_stream(messages, info):
        for index, part in enumerate(respond(messages, info).parts):
            if isinstance(part, TextPart):
                yield part.content
            elif isinstance(part, ToolCallPart):
                yield {index: DeltaToolCall(
                    name=part.tool_name, json_args=json.dumps(part.args_as_dict()), tool_call_id=part.tool_call_id,
                )}

    context = {"harness_mode": mode}
    prompt = compose_system_prompt_parts(
        identity=render_identity_prompt(**context),
        mode_prompt=render_mode_prompt(mode, **context),
        environment=f"Fixture workspace: {workspace}", active_plan=None, agents_md=None,
    )
    capabilities, _ = build_capabilities(
        mode, workspace_root=workspace, subagent_model=TestModel(call_tools=[]),
        runtime_default_mcp=[], desktop_mcp=[],
    )
    return Agent(
        FunctionModel(respond, stream_function=respond_stream), name="composed_file_tool_test",
        instructions=prompt.as_agent_instructions(),
        capabilities=[cap for cap in capabilities if type(cap).__name__ != "WebSearch"],
        deps_type=HarnessDeps, output_type=[str, DeferredToolRequests],
    )


@pytest.mark.asyncio
async def test_composed_agent_uses_all_file_tools_and_rg_execute(tmp_path, packaged_rg):
    steps = [
        ("write", {"path": "notes.txt", "content": "alpha\nneedle\n"}),
        ("read", {"path": "notes.txt"}),
        ("edit", {"path": "notes.txt", "old_string": "needle", "new_string": "needle_updated"}),
        ("grep", {"pattern": "needle_updated", "path": "notes.txt", "output_mode": "content"}),
        ("glob", {"pattern": "*.txt"}),
        ("ls", {}),
        ("execute", {"command": "rg --no-config --fixed-strings --line-number needle_updated notes.txt"}),
    ]
    calls = []
    returned = []

    def respond(messages, info):
        if calls:
            part = next(part for part in messages[-1].parts if isinstance(part, ToolReturnPart))
            returned.append(str(part.content))
            assert not str(part.content).startswith("Error:"), part.content
        if len(calls) == len(steps):
            return ModelResponse(parts=[TextPart("finished")])
        name, args = steps[len(calls)]
        assert name in {tool.name for tool in info.function_tools}
        assert "Fixture workspace:" in info.instructions
        calls.append(name)
        return ModelResponse(parts=[ToolCallPart(name, args, tool_call_id=f"step-{len(calls)}")])

    agent = composed_agent("dangerous-edit", tmp_path, respond)
    result = await agent.run("Exercise the fixture file tools.", deps=HarnessDeps(backend=build_backend(tmp_path)))
    assert result.output == "finished"
    assert calls == ["write", "read", "edit", "grep", "glob", "ls", "execute"]
    assert (tmp_path / "notes.txt").read_bytes() == b"alpha\nneedle_updated\n"
    assert "needle" in returned[1]
    assert "needle_updated" in returned[3]
    assert "notes.txt" in returned[4]
    assert "notes.txt" in returned[5]
    assert "2:needle_updated" in returned[6]


@pytest.mark.asyncio
async def test_composed_agent_defers_a_write_until_approved(tmp_path):
    def respond(messages, info):
        if any(isinstance(part, ToolReturnPart) for message in messages for part in message.parts):
            return ModelResponse(parts=[TextPart("approved write finished")])
        return ModelResponse(parts=[ToolCallPart(
            "write", {"path": "approved.txt", "content": "approved\n"}, tool_call_id="write-approval",
        )])

    agent = composed_agent("edit", tmp_path, respond)
    deps = HarnessDeps(backend=build_backend(tmp_path))
    pending = await agent.run("Write the fixture.", deps=deps)
    assert isinstance(pending.output, DeferredToolRequests)
    assert pending.output.approvals[0].tool_name == "write"
    assert not (tmp_path / "approved.txt").exists()
    finished = await agent.run(
        message_history=pending.all_messages(), deps=deps,
        deferred_tool_results=DeferredToolResults(approvals={"write-approval": True}),
    )
    assert finished.output == "approved write finished"
    assert (tmp_path / "approved.txt").read_bytes() == b"approved\n"
