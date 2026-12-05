"""The order the model reads the system prompt in: stable first, volatile last.

A provider's prefix cache reuses a prompt up to its first changed token. The
prompt has a stable bulk (the capabilities' guidance) and a volatile part (the
environment, the active plan, the user's workspace files), so the volatile part
has to come last. ``SystemPromptParts`` says which is which; these tests pin
that pydantic-ai really puts the tail after the capabilities' guidance.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Any

from local_runtime.prompts.system_prompt import (
    SystemPromptParts,
    compose_system_prompt,
    compose_system_prompt_parts,
)
from pydantic_ai import Agent, RunContext
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.models.function import AgentInfo, FunctionModel

SECTIONS: dict[str, Any] = {
    "identity": "IDENTITY",
    "mode_prompt": "MODE",
    "environment": "ENVIRONMENT",
    "active_plan": "PLAN",
    "agents_md": "AGENTS",
    "extra_sections": ["TRANSCRIPT", "SDK"],
}


def test_the_head_is_what_every_chat_shares_and_the_tail_what_differs() -> None:
    parts = compose_system_prompt_parts(**SECTIONS)

    assert parts.head == "IDENTITY\n\nMODE"
    assert parts.tail.split("\n\n")[0] == "ENVIRONMENT"
    assert parts.tail.endswith("AGENTS\n\nTRANSCRIPT\n\nSDK")
    assert "PLAN" in parts.tail


def test_the_parts_read_as_the_one_string_they_always_were() -> None:
    assert str(compose_system_prompt_parts(**SECTIONS)) == compose_system_prompt(**SECTIONS)


def test_a_prompt_with_nothing_volatile_has_only_a_head() -> None:
    parts = SystemPromptParts(head="HEAD", tail="")

    # A trailing newline so the next section starts after a blank line.
    assert parts.as_agent_instructions() == ["HEAD\n"]
    assert str(parts) == "HEAD"


class _Guidance(AbstractCapability[Any]):
    """A capability with static guidance and a block rebuilt each request, as
    the todo and memory capabilities and the Scratchpad do."""

    def get_instructions(self) -> list[str | Callable[[RunContext[Any]], str]]:
        return ["CAPABILITY GUIDANCE", lambda ctx: "PER-REQUEST BLOCK"]


def _what_the_model_reads(instructions: list[Any]) -> str:
    seen: list[str] = []

    async def respond(messages: list[Any], info: AgentInfo):
        seen.append(info.instructions or "")
        yield "ok"

    agent = Agent(
        FunctionModel(stream_function=respond),
        instructions=instructions,
        capabilities=[_Guidance()],
    )

    async def run() -> None:
        async with agent.run_stream("hi") as result:
            await result.get_output()

    asyncio.run(run())
    return seen[0]


def test_the_tail_comes_after_the_capabilities_guidance() -> None:
    """The prompt cache depends on this: the capabilities' guidance is most of
    the prompt, and must not sit behind anything that changes."""
    parts = SystemPromptParts(head="HEAD", tail="TAIL")

    seen = _what_the_model_reads(parts.as_agent_instructions())

    assert seen.index("HEAD") < seen.index("CAPABILITY GUIDANCE") < seen.index("TAIL")


def test_what_differs_per_chat_comes_after_the_skills_list(tmp_path) -> None:
    """Toolset guidance (the skills list, the subagents) is most of the prompt
    and the same in every chat. pydantic-ai sends it after the tail and the
    scratchpad block, which name this chat's workspace and folders, so a new
    chat would reuse the cached prefix only up to them; ChatContextLast moves
    them behind it."""
    from local_runtime.harness.capabilities.scratchpad.capability import ScratchpadCapability
    from local_runtime.harness.deps import HarnessDeps
    from local_runtime.harness.factory import build_backend
    from local_runtime.prompts.system_prompt import ChatContextLast
    from local_runtime.scratchpad.schema import ScratchpadRunScope
    from pydantic_ai.toolsets import FunctionToolset

    seen: list[str] = []

    async def respond(messages: list[Any], info: AgentInfo):
        seen.append(info.instructions or "")
        yield "ok"

    root = tmp_path / "chats" / "chat_1" / "scratchpad"
    agent = Agent(
        FunctionModel(stream_function=respond),
        instructions=SystemPromptParts(head="HEAD", tail="TAIL").as_agent_instructions(),
        # Computed per request, as the skills toolset's list is.
        toolsets=[FunctionToolset(instructions=lambda ctx: "SKILLS LIST")],
        capabilities=[_Guidance(), ScratchpadCapability(), ChatContextLast()],
        deps_type=HarnessDeps,
    )
    deps = HarnessDeps(
        backend=build_backend(tmp_path),
        scratchpad=ScratchpadRunScope(
            workspace_id="ws_1", chat_id="chat_1", root=root, work_dir=root / "work", references=[]
        ),
    )

    async def run() -> None:
        async with agent.run_stream("hi", deps=deps) as result:
            await result.get_output()

    asyncio.run(run())
    prompt = seen[0]

    shared = [prompt.index(text) for text in ("CAPABILITY GUIDANCE", "PER-REQUEST BLOCK", "SKILLS LIST")]
    assert prompt.startswith("HEAD")
    assert max(shared) < prompt.index("TAIL") < prompt.index(str(root / "work"))


def test_a_plain_string_prompt_would_have_put_it_before() -> None:
    """What the order was before: the same text, as one string at the front."""
    seen = _what_the_model_reads([str(SystemPromptParts(head="HEAD", tail="TAIL"))])

    assert seen.index("TAIL") < seen.index("CAPABILITY GUIDANCE")


def _main_agent_instructions(tmp_path) -> str:
    """What the model gets as its system prompt: the identity and mode, the
    real capability stack's guidance, and a per-chat tail."""
    from local_runtime.harness.deps import HarnessDeps
    from local_runtime.harness.factory import build_backend, build_capabilities
    from local_runtime.memory import MarkdownMemoryStore
    from local_runtime.prompts.system_prompt import render_identity_prompt, render_mode_prompt

    from tests.builtin_plugins import builtin_snapshot

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    capabilities, _ = build_capabilities(
        "edit",
        workspace_root=workspace,
        memory_store=MarkdownMemoryStore(tmp_path / "memory"),
        plugins=builtin_snapshot(),
    )
    parts = compose_system_prompt_parts(
        identity=render_identity_prompt(harness_mode="edit"),
        mode_prompt=render_mode_prompt("edit", harness_mode="edit"),
        environment="## Environment\n\n- Workspace root, where commands run: /w",
        active_plan=None,
        agents_md=None,
    )
    seen: list[str] = []

    async def respond(messages: list[Any], info: AgentInfo):
        seen.append(info.instructions or "")
        yield "ok"

    agent = Agent(
        FunctionModel(stream_function=respond),
        instructions=parts.as_agent_instructions(),
        capabilities=capabilities,
        deps_type=HarnessDeps,
    )
    deps = HarnessDeps(backend=build_backend(workspace))

    async def run() -> None:
        async with agent.run_stream("hi", deps=deps) as result:
            await result.get_output()

    asyncio.run(run())
    return seen[0]


def test_every_section_starts_after_a_blank_line(tmp_path) -> None:
    """pydantic-ai joins the agent's and the capabilities' texts with a single
    newline; each must end with one so a section never runs into the last."""
    lines = _main_agent_instructions(tmp_path).splitlines()

    crowded = [
        line
        for index, line in enumerate(lines)
        if index and line.startswith("## ") and lines[index - 1].strip()
    ]
    assert crowded == []


def test_shared_rules_are_stated_once(tmp_path) -> None:
    """Rules that apply to the whole agent live in the identity prompt; the
    mode, capability and Scratchpad texts don't repeat them."""
    instructions = _main_agent_instructions(tmp_path)

    for phrase in (
        "missing agent function",
        "avoid workspace approval",
        "inventory the whole machine",
        "function identifiers",
        "memory reads or writes",
    ):
        assert instructions.count(phrase) == 1, phrase
    assert "Apply memory silently" not in instructions
    assert "Environment and tool policy" not in instructions
