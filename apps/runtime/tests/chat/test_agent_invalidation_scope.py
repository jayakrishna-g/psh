"""A chat's agent rebuilds exactly when something it was built from changed.

A rebuild throws away the warm pydantic-ai Agent (model client, capability
stack, composed prompt) and, during an approval wait, forces the resume through
a rebuild too. Two mechanisms decide it:

* the turn-start check (``ChatAgent._check_inputs``) re-reads what the build
  read — stored preferences, the signed-in user, client context, the prompt's
  plan / AGENTS.md / handoff / SDK sections, user hooks, the default-MCP
  transports, the model registry's view of the chat's model, the MCP servers —
  and rebuilds on a baked-in difference, adopting preference changes that apply per run. It needs
  no event or writer cooperation, so these tests change the stored state
  directly and never call an invalidate method;
* explicit invalidations, now only early hints (composer saves, model edits).

Cases that used to rebuild for nothing are pinned too: a composer save that
re-sends the built preferences, a thinking-level change, a dropped-and-revived
MCP server (the pool re-enters the SAME object), a server the chat disabled,
and a model edit for a model the chat does not use.
"""

from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from local_runtime.chat.agent import ChatAgent, ChatAgentState
from local_runtime.chat.runtime_builder import BuildInputs, ReasoningEffort, ReasoningProfile
from local_runtime.chat.services import ChatServices
from local_runtime.chat.sessions import SessionManager
from local_runtime.composer import agent_build_key, normalize_composer_preferences
from local_runtime.customization.context_compaction import (
    ContextCompactionPreferences,
    ContextCompactionPreferencesStore,
)
from local_runtime.settings import RuntimeSettings


class _FakeRegistry:
    """The model registry's view of the chat's model: a fingerprint tests move."""

    def __init__(self) -> None:
        self.fingerprint: str | None = "model-v1"
        self.hang = False
        self.fail = False

    async def build_fingerprint(self, llm_id: str, *, incognito: bool = False) -> str | None:
        if self.hang:
            await asyncio.sleep(60)
        if self.fail:
            raise RuntimeError("registry outage")
        return self.fingerprint


class _FakeDefaultsPool:
    """What the runtime-default MCP pool would build right now, per server."""

    def __init__(self) -> None:
        self.transports = {"mr_hub_mcp": "transport-v1"}

    def fingerprints(self, **_: Any) -> dict[str, str]:
        return dict(self.transports)


class _FakeWorkspace:
    """Hands out pooled server objects by alias, minus per-chat disables."""

    def __init__(
        self,
        servers: dict[str, object],
        *,
        agents_md: str | None = None,
        root: Path = Path("/tmp/project"),
    ) -> None:
        self.servers = dict(servers)
        self.agents_md = agents_md
        self.workspace_root = root
        self.llm_registry = _FakeRegistry()
        self.calls: list[set[str]] = []

    def mcp_toolsets(self, disabled_aliases=frozenset()) -> list[object]:
        self.calls.append(set(disabled_aliases))
        return [s for alias, s in sorted(self.servers.items()) if alias not in disabled_aliases]

    def context_file_section(self) -> str | None:
        return self.agents_md


class _Stored:
    """What the build and the turn-start check read: the chat row, the
    signed-in user, and the chat's meta file. Tests mutate it directly."""

    def __init__(self, preferences: dict[str, Any], data_root: Path) -> None:
        self.metadata: dict[str, Any] = {"composer_preferences": preferences}
        self.extra: dict[str, Any] = {}
        self.user_id: str | None = "u1"
        self.active_plan: str | None = None  # the bound plan's slug
        self.fail_reads = False
        self._data_root = data_root

    def write_plan(self, slug: str, content: str) -> None:
        """Bind a plan, or rewrite the bound one in place (same slug)."""
        from local_runtime.persistence.chat.chat_plans import ChatPlanFileStore

        plan = ChatPlanFileStore(self._data_root).write(
            workspace_id="ws1", chat_id="chat_x", name=slug, content=content
        )
        self.active_plan = plan.slug  # the store normalizes it (add-login -> add_login)

    def chat(self) -> Any:
        if self.fail_reads:
            raise RuntimeError("chat store unavailable")
        return SimpleNamespace(metadata=dict(self.metadata), extra=dict(self.extra))


@pytest.fixture(autouse=True)
def _isolated_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """User hooks live in ~/.cairnly/hooks.json; never read the developer's."""
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    return home


def _chat_agent(tmp_path: Path) -> ChatAgent:
    return ChatAgent(
        chat_id="chat_x",
        services=ChatServices(
            chat_store=MagicMock(),
            chat_service=MagicMock(),
            workspace_store=MagicMock(),
            workspace_registry=MagicMock(),
            message_store=MagicMock(),
            chat_meta_store=MagicMock(data_root=tmp_path),
            auth=MagicMock(),
            gateway_url="http://localhost:1234",
            session_factory=MagicMock(),
        ),
    )


async def _built_agent(
    tmp_path: Path,
    workspace: _FakeWorkspace,
    prefs: dict[str, Any] | None = None,
) -> tuple[ChatAgent, _Stored]:
    """An IDLE agent as if ``_build`` had run against ``workspace`` and the
    stored state; the real builder computes its ``BuildInputs``."""
    stored = _Stored(prefs or {"mode": "edit", "llm_id": "model-a"}, tmp_path)
    agent = _chat_agent(tmp_path)
    builder = agent._runtime_builder
    builder._chat_store.get_chat_by_id = AsyncMock(side_effect=lambda _id: stored.chat())
    builder._auth.get_authenticated_user = AsyncMock(
        side_effect=lambda: {"id": stored.user_id} if stored.user_id else None
    )
    builder._defaults_mcp = _FakeDefaultsPool()
    # Runtime-wide preferences (compaction) come from this test's data dir.
    builder._settings = SimpleNamespace(resolved_data_dir=tmp_path)
    builder._lookup_workspace_id = AsyncMock(return_value="ws1")
    builder._meta_store.load = MagicMock(
        side_effect=lambda **_: SimpleNamespace(active_plan=stored.active_plan)
    )

    agent._built_inputs = await builder.read_inputs(workspace=workspace)
    agent._composer_prefs = agent._built_inputs.preferences
    agent._agent = MagicMock()
    agent._llm_id = agent._composer_prefs.llm_id
    agent.workspace = workspace
    agent.workspace_id = "ws1"
    agent._mcp_toolsets = tuple(
        workspace.mcp_toolsets(set(agent._composer_prefs.disabled_mcp_server_ids))
    )
    await agent._lifecycle_controller.prepare_requested()
    await agent._lifecycle_controller.prepare_succeeded()
    agent._build = AsyncMock()
    return agent, stored


async def _turn_rebuilds(agent: ChatAgent) -> bool:
    """Run the turn-start path; report whether it rebuilt."""
    agent._build.reset_mock()
    await agent._ensure_built()
    return agent._build.await_count == 1


# ── the build key ────────────────────────────────────────────────────────


def test_build_key_ignores_list_order_and_fields_applied_per_run() -> None:
    a = {
        "mode": "edit",
        "llm_id": "m",
        "thinking_level": "low",
        "disabled_mcp_server_ids": ["x", "y"],
        "extra_tool_server_ids": ["one"],
    }
    b = {
        "mode": "edit",
        "llm_id": "m",
        "thinking_level": "max",
        "disabled_mcp_server_ids": ["y", "x"],
        "extra_tool_server_ids": ["two"],
    }
    assert agent_build_key(a) == agent_build_key(b)


@pytest.mark.parametrize(
    "change",
    [
        {"mode": "plan"},
        {"llm_id": "other"},
        {"incognito": True},
        {"auto_mode": True},
        {"disabled_mcp_server_ids": ["fs"]},
        {"enabled_runtime_default_mcp_server_ids": ["mr_hub"]},
    ],
)
def test_build_key_sees_every_preference_the_build_bakes_in(change: dict) -> None:
    base = {"mode": "edit", "llm_id": "m"}
    assert agent_build_key(base) != agent_build_key({**base, **change})


# ── turn-start check: no writer has to remember to invalidate ────────────


@pytest.mark.asyncio
async def test_nothing_changed_keeps_the_agent(tmp_path: Path) -> None:
    agent, _ = await _built_agent(tmp_path, _FakeWorkspace({"fs": object()}))

    assert not await _turn_rebuilds(agent)
    assert not await _turn_rebuilds(agent)


def _write_hooks(root: Path, command: str) -> None:
    (root / ".cairnly").mkdir(parents=True, exist_ok=True)
    (root / ".cairnly" / "hooks.json").write_text(
        json.dumps(
            {"hooks": {"PreToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": command}]}]}}
        )
    )


@pytest.mark.parametrize(
    ("mutate", "field"),
    [
        (lambda s, w, a: s.metadata.update(composer_preferences={"mode": "plan", "llm_id": "model-a"}),
         "preferences_key"),
        (lambda s, w, a: setattr(s, "user_id", "u2"), "authenticated_user_id"),
        (lambda s, w, a: setattr(s, "user_id", None), "authenticated_user_id"),
        (lambda s, w, a: s.write_plan("add-login", "1. Add the form."), "active_plan"),
        (lambda s, w, a: s.extra.update(client_context={"host_client": "cli", "shell": "/bin/zsh"}),
         "client_context"),
        (lambda s, w, a: s.metadata.update(cairnly_runtime={"instructions": "Be brief."}),
         "sdk_instructions"),
        (lambda s, w, a: setattr(w, "agents_md", "Use npm."), "agents_md"),
        # Moving the root also moves where hooks are read from.
        (lambda s, w, a: setattr(w, "workspace_root", Path("/somewhere/else")),
         ["workspace_root", "hooks"]),
        # The model registry's view moved: a provider key / URL edit (which also
        # closes the provider's shared HTTP client), a catalog context-window
        # change, a deleted model.
        (lambda s, w, a: setattr(w.llm_registry, "fingerprint", "model-v2"), "model_fingerprint"),
        # MR Hub's GitLab / Harness token connected or rotated: the pool swapped
        # the transport; the agent still holds the old object.
        (lambda s, w, a: a._runtime_builder._defaults_mcp.transports.update(mr_hub_mcp="transport-v2"),
         "default_mcp"),
        (lambda s, w, a: _write_hooks(w.workspace_root, "echo changed"), "hooks"),
    ],
    ids=[
        "mode", "account-switch", "sign-out", "plan", "client", "sdk-instructions", "agents-md",
        "workspace-root", "model", "default-mcp-token", "hooks",
    ],
)
@pytest.mark.asyncio
async def test_a_changed_input_rebuilds_without_any_invalidate_call(
    tmp_path: Path, mutate: Any, field: str
) -> None:
    workspace = _FakeWorkspace({}, agents_md="Use pnpm.", root=tmp_path / "project")
    (tmp_path / "project").mkdir()
    _write_hooks(workspace.workspace_root, "echo original")
    agent, stored = await _built_agent(tmp_path, workspace)
    before = agent._built_inputs

    mutate(stored, workspace, agent)
    current = await agent._runtime_builder.read_inputs(workspace=agent.workspace)

    assert current.rebuild_differences(before) == ([field] if isinstance(field, str) else field)
    assert await _turn_rebuilds(agent)
    assert agent.state == ChatAgentState.IDLE


@pytest.mark.asyncio
async def test_a_plugin_added_to_the_config_rebuilds_once(tmp_path: Path) -> None:
    from local_runtime.plugins.manager import PluginManager

    agent, _ = await _built_agent(tmp_path, _FakeWorkspace({}))
    agent._runtime_builder._plugins = PluginManager(tmp_path, discover=lambda: [])
    agent._built_inputs = await agent._runtime_builder.read_inputs(workspace=agent.workspace)
    assert not await _turn_rebuilds(agent)

    (tmp_path / "config.toml").write_text('[plugins]\ncapabilities = ["Thinking"]')

    assert await _turn_rebuilds(agent)
    agent._built_inputs = await agent._runtime_builder.read_inputs(workspace=agent.workspace)
    assert not await _turn_rebuilds(agent)


@pytest.mark.asyncio
async def test_a_bound_plan_edited_in_place_rebuilds(tmp_path: Path) -> None:
    # Same slug, new text: the prompt carries the text, so the text is what's compared.
    agent, stored = await _built_agent(tmp_path, _FakeWorkspace({}))
    stored.write_plan("add-login", "1. Add the form.")
    agent._built_inputs = await agent._runtime_builder.read_inputs(workspace=agent.workspace)

    stored.write_plan("add-login", "1. Add the form.\n2. Add the tests.")

    assert await _turn_rebuilds(agent)


@pytest.mark.parametrize("outage", ["no-answer", "error", "hang"])
@pytest.mark.asyncio
async def test_an_unknown_model_fingerprint_keeps_a_working_agent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, outage: str
) -> None:
    # A registry outage must not turn "can't tell" into "rebuild": the rebuild
    # would hit the same outage and fail a chat whose agent is fine.
    from local_runtime.chat import runtime_builder

    monkeypatch.setattr(runtime_builder, "_MODEL_FINGERPRINT_TIMEOUT_SECONDS", 0.05)
    workspace = _FakeWorkspace({})
    agent, _ = await _built_agent(tmp_path, workspace)

    if outage == "no-answer":
        workspace.llm_registry.fingerprint = None
    elif outage == "error":
        workspace.llm_registry.fail = True
    else:
        workspace.llm_registry.hang = True

    assert not await _turn_rebuilds(agent)


@pytest.mark.asyncio
async def test_a_known_model_fingerprint_after_an_unknown_one_rebuilds_once(tmp_path: Path) -> None:
    # Built during an outage (fingerprint unknown), registry back afterwards.
    workspace = _FakeWorkspace({})
    workspace.llm_registry.fingerprint = None
    agent, _ = await _built_agent(tmp_path, workspace)

    workspace.llm_registry.fingerprint = "model-v1"

    assert await _turn_rebuilds(agent)


@pytest.mark.asyncio
async def test_hooks_that_are_unchanged_are_not_a_change(tmp_path: Path) -> None:
    workspace = _FakeWorkspace({}, root=tmp_path / "project")
    (tmp_path / "project").mkdir()
    _write_hooks(workspace.workspace_root, "echo same")
    agent, _ = await _built_agent(tmp_path, workspace)

    _write_hooks(workspace.workspace_root, "echo same")  # rewritten, same content

    assert not await _turn_rebuilds(agent)


@pytest.mark.asyncio
async def test_signing_in_rebuilds_an_agent_built_signed_out(tmp_path: Path) -> None:
    # Built without a user it has no per-user MCP servers; the next turn after
    # sign-in should get them.
    agent, stored = await _built_agent(tmp_path, _FakeWorkspace({}))
    stored.user_id = None
    agent._built_inputs = await agent._runtime_builder.read_inputs(workspace=agent.workspace)

    stored.user_id = "u1"

    assert await _turn_rebuilds(agent)


@pytest.mark.asyncio
async def test_an_agents_md_edit_rebuilds(tmp_path: Path) -> None:
    workspace = _FakeWorkspace({}, agents_md="Use pnpm.")
    agent, _ = await _built_agent(tmp_path, workspace)

    workspace.agents_md = "Use npm."

    assert await _turn_rebuilds(agent)


@pytest.mark.asyncio
async def test_a_changed_compaction_threshold_rebuilds(tmp_path: Path) -> None:
    # The threshold is baked into the context capability and the subagents.
    agent, _ = await _built_agent(tmp_path, _FakeWorkspace({}))
    store = ContextCompactionPreferencesStore(tmp_path)

    store.write(ContextCompactionPreferences())
    assert not await _turn_rebuilds(agent), "saving the defaults changes nothing"

    store.write(ContextCompactionPreferences(threshold_percent=70, threshold_tokens=200_000))
    assert await _turn_rebuilds(agent)


@pytest.mark.asyncio
async def test_an_unreadable_compaction_file_keeps_the_agent_on_the_defaults(
    tmp_path: Path,
) -> None:
    agent, _ = await _built_agent(tmp_path, _FakeWorkspace({}))

    (tmp_path / "context-compaction-preferences.json").write_text("{broken")

    assert not await _turn_rebuilds(agent)


@pytest.mark.asyncio
async def test_a_stored_thinking_change_is_adopted_without_a_rebuild(tmp_path: Path) -> None:
    agent, stored = await _built_agent(
        tmp_path, _FakeWorkspace({}), {"llm_id": "private-kimi", "thinking_level": "low"}
    )
    agent._reasoning_profile = ReasoningProfile(llm_id="private-kimi", incognito=False)
    warm = agent._agent

    stored.metadata["composer_preferences"] = {"llm_id": "private-kimi", "thinking_level": "max"}

    assert not await _turn_rebuilds(agent)
    assert agent._agent is warm
    assert isinstance(agent._reasoning_capability, ReasoningEffort)
    assert agent._reasoning_capability.effort == "max"
    # What the next recovery checkpoint records tracks the stored chat.
    assert agent._composer_prefs.thinking_level == "max"
    assert agent._built_inputs.preferences.thinking_level == "max"


@pytest.mark.asyncio
async def test_unreadable_inputs_rebuild(tmp_path: Path) -> None:
    agent, stored = await _built_agent(tmp_path, _FakeWorkspace({}))
    stored.fail_reads = True

    agent._build.reset_mock()
    await agent._check_inputs()

    assert agent._invalidated is True


def test_rebuild_differences_never_names_the_adopted_preferences() -> None:
    def inputs(**overrides: Any) -> BuildInputs:
        values: dict[str, Any] = {
            "workspace_id": "ws1",
            "workspace_root": "/p",
            "authenticated_user_id": "u1",
            "preferences_key": agent_build_key({"llm_id": "m"}),
            "client_context": "{}",
            "handoff_section": None,
            "sdk_instructions": None,
            "agents_md": None,
            "active_plan": None,
            "hooks": (),
            "default_mcp": (),
            "model_fingerprint": "fp",
            "context_compaction": ContextCompactionPreferences(),
            "preferences": normalize_composer_preferences({"llm_id": "m"}),
        }
        values.update(overrides)
        return BuildInputs(**values)

    thinking = normalize_composer_preferences({"llm_id": "m", "thinking_level": "max"})
    assert inputs(preferences=thinking).rebuild_differences(inputs()) == []
    assert inputs(active_plan="p").rebuild_differences(inputs()) == ["active_plan"]
    earlier = ContextCompactionPreferences(threshold_percent=70)
    assert inputs(context_compaction=earlier).rebuild_differences(inputs()) == [
        "context_compaction"
    ]


# ── MCP servers ───────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_a_dropped_and_revived_server_keeps_the_agent(tmp_path: Path) -> None:
    # The pool reconnects by re-entering the SAME server object.
    agent, _ = await _built_agent(tmp_path, _FakeWorkspace({"fs": object(), "git": object()}))

    assert not await _turn_rebuilds(agent)


@pytest.mark.asyncio
async def test_a_dropped_server_rebuilds(tmp_path: Path) -> None:
    workspace = _FakeWorkspace({"fs": object(), "git": object()})
    agent, _ = await _built_agent(tmp_path, workspace)

    del workspace.servers["git"]

    assert await _turn_rebuilds(agent)


@pytest.mark.asyncio
async def test_a_reconfigured_server_rebuilds(tmp_path: Path) -> None:
    # An mcp.json edit reconnects the server as a NEW object; the agent still
    # holds the torn-down one.
    workspace = _FakeWorkspace({"fs": object()})
    agent, _ = await _built_agent(tmp_path, workspace)

    workspace.servers["fs"] = object()

    assert await _turn_rebuilds(agent)


@pytest.mark.asyncio
async def test_a_change_to_a_server_this_chat_disabled_is_ignored(tmp_path: Path) -> None:
    workspace = _FakeWorkspace({"fs": object(), "noisy": object()})
    agent, _ = await _built_agent(
        tmp_path, workspace, {"llm_id": "model-a", "disabled_mcp_server_ids": ["noisy"]}
    )

    workspace.servers["noisy"] = object()

    assert not await _turn_rebuilds(agent)
    assert workspace.calls[-1] == {"noisy"}


@pytest.mark.asyncio
async def test_a_failing_toolset_lookup_rebuilds(tmp_path: Path) -> None:
    workspace = _FakeWorkspace({"fs": object()})
    agent, _ = await _built_agent(tmp_path, workspace)

    workspace.mcp_toolsets = MagicMock(side_effect=RuntimeError("boom"))

    assert await _turn_rebuilds(agent)


@pytest.mark.asyncio
async def test_an_explicit_invalidation_is_never_downgraded(tmp_path: Path) -> None:
    agent, _ = await _built_agent(tmp_path, _FakeWorkspace({"fs": object()}))

    agent.invalidate()

    assert await _turn_rebuilds(agent)


@pytest.mark.asyncio
async def test_release_forgets_what_the_agent_was_built_from(tmp_path: Path) -> None:
    agent, _ = await _built_agent(tmp_path, _FakeWorkspace({"fs": object()}))
    await agent.suspend()
    assert agent._mcp_toolsets is None
    assert agent._built_inputs is None


# ── composer saves (an early hint on top of the turn-start check) ────────


@pytest.mark.asyncio
async def test_resaving_the_built_preferences_keeps_the_agent(tmp_path: Path) -> None:
    agent, _ = await _built_agent(tmp_path, _FakeWorkspace({}))

    assert agent.invalidate_for_preferences({"llm_id": "model-a", "mode": "edit"}) is False
    assert not await _turn_rebuilds(agent)


@pytest.mark.asyncio
async def test_a_changed_save_rebuilds(tmp_path: Path) -> None:
    agent, _ = await _built_agent(tmp_path, _FakeWorkspace({}))

    assert agent.invalidate_for_preferences({"llm_id": "model-a", "mode": "plan"}) is True
    assert agent._invalidated is True


@pytest.mark.asyncio
async def test_a_save_mid_turn_defers_the_rebuild(tmp_path: Path) -> None:
    # The running turn's recovery checkpoint already recorded its preferences,
    # so even a per-run-only change waits for the turn to end.
    agent, _ = await _built_agent(tmp_path, _FakeWorkspace({}), {"llm_id": "m", "thinking_level": "low"})

    async with agent._turn_lock:
        assert agent.invalidate_for_preferences({"llm_id": "m", "thinking_level": "max"}) is True
        assert agent._composer_prefs.thinking_level == "low"
        assert agent._rebuild_pending is True
        assert agent._invalidated is False


@pytest.mark.asyncio
async def test_an_unread_field_save_is_adopted(tmp_path: Path) -> None:
    agent, _ = await _built_agent(tmp_path, _FakeWorkspace({}))

    assert agent.invalidate_for_preferences(
        {"llm_id": "model-a", "mode": "edit", "extra_tool_server_ids": ["docs"]}
    ) is False

    assert agent._composer_prefs.extra_tool_server_ids == ["docs"]


def test_a_save_on_an_unbuilt_agent_is_a_noop(tmp_path: Path) -> None:
    # Nothing is built, so the next turn builds from the stored preferences.
    agent = _chat_agent(tmp_path)
    assert agent.invalidate_for_preferences({"llm_id": "anything"}) is False
    assert agent._invalidated is False


# ── SessionManager scoping ───────────────────────────────────────────────


async def _manager_with(
    tmp_path: Path, agents: list[MagicMock], *, auto_review_llm_id: str = ""
) -> SessionManager:
    settings = RuntimeSettings(
        dev_mode=True,
        default_cwd=tmp_path,
        db_path=tmp_path / "t.db",
        auto_review_llm_id=auto_review_llm_id,
    )
    manager = SessionManager(settings, MagicMock(), session_factory=MagicMock())
    for agent in agents:

        async def _make(agent: MagicMock = agent) -> MagicMock:
            return agent

        await manager.chat_agents.get_or_create(agent.chat_id, _make)
    return manager


def _fake_agent(chat_id: str, llm_id: str) -> MagicMock:
    agent = MagicMock(chat_id=chat_id, workspace_id="ws1")
    agent.uses_llm.side_effect = lambda candidate: candidate == llm_id
    return agent


@pytest.mark.asyncio
async def test_a_model_edit_invalidates_only_chats_on_that_model(tmp_path: Path) -> None:
    on_a, on_b = _fake_agent("c1", "model-a"), _fake_agent("c2", "model-b")
    manager = await _manager_with(tmp_path, [on_a, on_b])

    assert manager.invalidate_agents_using_llm("model-a") == 1

    on_a.invalidate.assert_called_once()
    on_b.invalidate.assert_not_called()


@pytest.mark.asyncio
async def test_an_auto_review_model_edit_invalidates_every_chat(tmp_path: Path) -> None:
    # The reviewer is built into every chat's capability stack.
    on_a, on_b = _fake_agent("c1", "model-a"), _fake_agent("c2", "model-b")
    manager = await _manager_with(tmp_path, [on_a, on_b], auto_review_llm_id="reviewer")

    assert manager.invalidate_agents_using_llm("reviewer") == 2

    on_a.invalidate.assert_called_once()
    on_b.invalidate.assert_called_once()


def test_idle_suspend_waits_thirty_minutes() -> None:
    # Suspending drops the built agent; at 5 minutes it hit anyone who read a
    # long answer before replying. Safe now that tokens resolve per request
    # and identity changes rebuild at turn start.
    from local_runtime.chat.registry import DEFAULT_IDLE_TTL_SECONDS

    assert DEFAULT_IDLE_TTL_SECONDS == 1800.0


# ── the check runs inside the turn lock ──────────────────────────────────────


@pytest.mark.asyncio
async def test_the_check_runs_under_the_turn_lock_and_flags_stale_at_once(tmp_path: Path) -> None:
    # Input checks and builds serialize with turn admission: a prompt that
    # arrives mid-turn waits for the lock, so by the time it checks nothing is
    # streaming and the rebuild is taken now rather than deferred.
    agent, stored = await _built_agent(tmp_path, _FakeWorkspace({}))
    stored.metadata["composer_preferences"] = {"mode": "plan", "llm_id": "model-a"}

    async with agent._turn_lock:
        await agent._check_inputs()

        assert agent._invalidated is True


# ── default MCP servers that were enabled but did not connect ────────────────


def test_a_failed_default_mcp_connect_backs_off_and_resets_on_success(tmp_path: Path) -> None:
    agent = _chat_agent(tmp_path)
    delays = []
    for _ in range(6):
        before = time.monotonic()
        agent._track_default_mcp(["mr_hub_mcp"])
        delays.append(round(agent._default_mcp_retry_at - before))

    assert delays == [60, 120, 240, 480, 600, 600]  # doubling, capped at ten minutes

    agent._track_default_mcp([])

    assert agent._missing_default_mcp == ()
    assert agent._default_mcp_failures == 0
    assert agent._default_mcp_retry_at == 0.0


def test_default_mcp_backoff_stays_capped_after_thousands_of_failures(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        "local_runtime.chat.agent.time", SimpleNamespace(monotonic=lambda: 100.0)
    )
    agent = _chat_agent(tmp_path)

    for attempt in range(2048):
        agent._track_default_mcp(["mr_hub_mcp"])
        if attempt >= 4:
            assert agent._default_mcp_retry_at == 700.0


@pytest.mark.asyncio
async def test_a_default_mcp_server_that_failed_to_connect_is_retried_after_the_delay(
    tmp_path: Path,
) -> None:
    agent, _ = await _built_agent(tmp_path, _FakeWorkspace({}))
    agent._track_default_mcp(["mr_hub_mcp"])  # the build could not acquire it

    # Same fingerprint as when it failed, but the delay has not passed.
    assert not await _turn_rebuilds(agent)

    agent._default_mcp_retry_at = 0.0  # the delay has passed

    assert await _turn_rebuilds(agent)


@pytest.mark.asyncio
async def test_a_failed_default_mcp_server_the_chat_no_longer_wants_is_not_retried(
    tmp_path: Path,
) -> None:
    agent, _ = await _built_agent(tmp_path, _FakeWorkspace({}))
    agent._track_default_mcp(["mr_hub_mcp"])
    agent._default_mcp_retry_at = 0.0
    # Disabled for this chat since: it no longer appears among the enabled servers.
    agent._runtime_builder._defaults_mcp.transports.clear()
    agent._built_inputs = await agent._runtime_builder.read_inputs(workspace=agent.workspace)

    assert not await _turn_rebuilds(agent)


@pytest.mark.asyncio
async def test_nothing_is_retried_when_every_default_mcp_server_connected(tmp_path: Path) -> None:
    agent, _ = await _built_agent(tmp_path, _FakeWorkspace({}))
    agent._track_default_mcp([])
    agent._default_mcp_retry_at = 0.0

    assert not await _turn_rebuilds(agent)
