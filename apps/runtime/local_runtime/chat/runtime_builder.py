"""Build the heavy pydantic-ai runtime for a chat."""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
from dataclasses import dataclass, fields
from pathlib import Path
from typing import Any, cast

import structlog
from pydantic_ai import Agent, DeferredToolRequests
from pydantic_ai.capabilities import AbstractCapability, Thinking
from pydantic_ai.settings import ModelSettings, ThinkingEffort
from pydantic_ai.toolsets import FunctionToolset
from sqlalchemy import select

from local_runtime.chat.constants import (
    AGENT_OUTPUT_RETRY_LIMIT,
    AGENT_RETRY_LIMIT,
)
from local_runtime.chat.services import ChatServices
from local_runtime.composer import (
    agent_build_key,
    normalize_composer_preferences,
    normalize_optional_identifier,
)
from local_runtime.context import normalize_client_context
from local_runtime.customization.context_compaction import (
    ContextCompactionPreferences,
    load_context_compaction_preferences,
)
from local_runtime.handoff.chat_bundle import handoff_prompt_section
from local_runtime.harness.auto_review import guard_external_toolset
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.factory import build_backend, build_capabilities, resolve_mode
from local_runtime.harness.hooks import HooksCapability, load_hooks
from local_runtime.manager.context import is_manager_chat_id
from local_runtime.mcp.defaults import authenticated_cairnly_user_id_from_user
from local_runtime.memory import (
    MarkdownMemoryStore,
    ScopedMemoryRepository,
    provision_machine_memory,
)
from local_runtime.persistence.artifact.artifact_store import ArtifactStore
from local_runtime.persistence.chat.chat_plans import ChatPlanFileStore as PlanStore
from local_runtime.persistence.files.file_layout import global_memory_dir
from local_runtime.persistence.sql.models import ChatModel
from local_runtime.plugins.capability import drop_unusable, offers_tool, reserve_tool_names
from local_runtime.plugins.manager import PluginSnapshot
from local_runtime.prompts.system_prompt import (
    ChatContextLast,
    SystemPromptParts,
    compose_system_prompt_parts,
    render_identity_prompt,
    render_mode_prompt,
)
from local_runtime.scheduled_tasks.agent_tools import (
    build_scheduler_toolset,
    scheduler_tools_allowed,
)
from local_runtime.schemas.common import ComposerPreferences
from local_runtime.schemas.storage import BuiltChatRuntime
from local_runtime.skills.toolset import with_install_approval

logger = structlog.get_logger(__name__)


def chat_artifact_root(data_root: Path, *, incognito: bool) -> Path | None:
    """The artifacts folder as a chat's writable root, or None for an incognito chat.

    Incognito chats get no artifact tools (``add_artifacts``), so the folder
    isn't theirs to write either. The backend keeps this for its life while
    the tools follow the incognito toggle on every build, so a chat switched
    to incognito midway can still reach the folder, with no tools to find
    artifacts in it.
    """
    return None if incognito else ArtifactStore(data_root).directory


# Effort values that pydantic-ai's unified ``Thinking`` capability accepts (its
# ``ThinkingLevel``). Models transmit through ``Thinking``, so a level
# outside this set falls back to the provider-specific ``reasoning_effort`` path
# instead of crashing the unified map.
_GENERIC_THINKING_LEVELS = frozenset({"minimal", "low", "medium", "high", "xhigh"})


def _sdk_instructions_from_metadata(metadata: dict[str, Any]) -> str | None:
    sdk_meta = metadata.get("cairnly_runtime")
    if not isinstance(sdk_meta, dict):
        return None
    instructions = sdk_meta.get("instructions")
    if not isinstance(instructions, str) or not instructions.strip():
        return None
    return "Cairnly SDK instructions.\n\n" + instructions.strip()


@dataclass
class ReasoningEffort(AbstractCapability[Any]):
    """Per-chat reasoning effort applied to the main agent.

    Follows opencode's ``reasoningEffort`` provider option for openai-compatible
    providers: the composer's generic ``thinking_level`` is sent as the
    OpenAI-compatible ``reasoning_effort`` request field, using the gateway's own
    vocabulary (for example ``low`` / ``high`` / ``max``).

    It sets the provider-specific ``openai_reasoning_effort`` model setting, which
    pydantic-ai writes to the request verbatim. This deliberately avoids the unified
    ``thinking`` setting, whose ``OPENAI_REASONING_EFFORT_MAP`` only knows
    ``minimal``..``xhigh`` and raises ``KeyError`` on ``max``.
    """

    effort: str

    def get_model_settings(self) -> ModelSettings | None:
        # The composer protocol is generic (any non-empty string); the gateway's
        # vocabulary is a superset of pydantic-ai's static Literal, so pass the
        # value through unchanged. The openai SDK serializes it without
        # re-validating the Literal at runtime.
        return cast(ModelSettings, {"openai_reasoning_effort": self.effort})


def _reasoning_capability(
    thinking_level: str | None,
    *,
    llm_id: str,
    incognito: bool,
    default_reasoning_effort: str | None = None,
    reasoning_levels: list[str] | None = None,
) -> AbstractCapability[Any] | None:
    """Build the per-chat reasoning capability, or ``None`` when thinking is off.

    Reasoning vocabulary is independent of gateway routing and privacy mode:

    * Levels in ``Thinking``'s accepted set → pydantic-ai's portable ``Thinking``
      capability, which adapts to the provider.
    * Any other level (a provider's own vocabulary, e.g. ``max``) →
      ``ReasoningEffort`` (provider-specific ``openai_reasoning_effort``), so it
      reaches the provider verbatim instead of crashing the unified effort map.
    """
    if reasoning_levels is not None:
        if thinking_level not in reasoning_levels:
            thinking_level = None
        if default_reasoning_effort not in reasoning_levels:
            default_reasoning_effort = None
    thinking_level = thinking_level or default_reasoning_effort
    if not thinking_level:
        return None
    if thinking_level not in _GENERIC_THINKING_LEVELS:
        return ReasoningEffort(effort=thinking_level)
    return Thinking(effort=cast(ThinkingEffort, thinking_level))  # a _GENERIC_THINKING_LEVELS member


@dataclass(frozen=True)
class ReasoningProfile:
    """What a built agent needs to derive its reasoning capability per run.

    Thinking effort is pure per-request model settings, so it is applied as a
    per-run capability (pydantic-ai merges run capabilities with the agent's)
    rather than baked into the Agent: switching the level then needs no
    rebuild. The model-bound inputs here only change with ``llm_id`` /
    ``incognito``, which do rebuild.
    """

    llm_id: str
    incognito: bool
    reasoning_levels: list[str] | None = None
    default_reasoning_effort: str | None = None

    def capability(self, thinking_level: str | None) -> AbstractCapability[Any] | None:
        return _reasoning_capability(
            thinking_level,
            reasoning_levels=self.reasoning_levels,
            llm_id=self.llm_id,
            incognito=self.incognito,
            default_reasoning_effort=self.default_reasoning_effort,
        )


#: How long the turn-start check may wait on the model registry. A fresh
#: gateway catalog fetch is the only slow path, and it is the same fetch the
#: turn's own request would make; past this the answer is "unknown", not "stale".
_MODEL_FINGERPRINT_TIMEOUT_SECONDS = 2.0

#: Inputs whose current value can legitimately be unknown (an outage). Keep
#: a working agent then, but rebuild once a previously unknown build input is
#: readable so subsequent changes can be detected against a verified baseline.
_UNKNOWN_IS_NOT_A_CHANGE = frozenset({"model_fingerprint"})


@dataclass(frozen=True)
class BuildInputs:
    """What a built agent was assembled from that can change under it.

    The ChatAgent re-reads these at the start of every turn (and before an
    approval resume) and compares: a difference in anything baked into the
    Agent rebuilds it, a difference only in ``preferences`` fields applied per
    run is adopted in place. Correctness therefore does not depend on every
    writer remembering to invalidate, or on an event arriving — the explicit
    invalidations elsewhere are early hints.

    The build records these *before* it reads them for its own use, and takes
    the prompt sections, hooks and model from this one snapshot. A change that
    races the build then shows up as a difference at the next turn (one extra
    rebuild) instead of being absorbed into an agent that has the older value.

    Deliberately absent: the environment block (date, git). It sits right
    before the message history, so rebuilding on a new commit or a new day
    would discard the prompt cache for the whole conversation.
    """

    workspace_id: str
    workspace_root: str
    authenticated_user_id: str | None
    # agent_build_key(preferences): the slice of preferences baked into the Agent.
    preferences_key: tuple[Any, ...]
    client_context: str
    handoff_section: str | None
    sdk_instructions: str | None
    agents_md: str | None
    # The text of the plan the prompt carries (not its slug: a plan edited in
    # place keeps its slug).
    active_plan: str | None
    # User hooks (~/.cairnly/hooks.json, <workspace>/.cairnly/hooks.json), in run order.
    # No watcher covers them, so without this an edit waited for any other rebuild.
    hooks: tuple[Any, ...]
    # (server_id, transport fingerprint) for each runtime-default MCP server —
    # headers, URL, GitLab/Harness token hashes. The pool swaps a transport when
    # one changes; an agent keeps the object it was handed until it rebuilds.
    default_mcp: tuple[tuple[str, str], ...]
    # Hash of what the model registry resolves for the chat's model: provider
    # key / URL / client, model settings, context window, input capabilities.
    # ``None`` when the registry could not say.
    model_fingerprint: str | None
    # When history is compacted (Settings, one file per Runtime). Baked into
    # the context capability and subagents, so a change rebuilds the agent.
    context_compaction: ContextCompactionPreferences
    # Full preferences; fields outside ``preferences_key`` (the thinking
    # level, ids the build never reads) are adopted without a rebuild.
    preferences: ComposerPreferences
    # The user's plugins (config.toml and installed packages).
    plugins: PluginSnapshot | None = None

    def rebuild_differences(self, other: BuildInputs) -> list[str]:
        """Names of the baked-in inputs that differ from ``other``."""
        changed = []
        for f in fields(self):
            if f.name == "preferences":
                continue
            mine, theirs = getattr(self, f.name), getattr(other, f.name)
            if mine == theirs:
                continue
            if f.name in _UNKNOWN_IS_NOT_A_CHANGE and mine is None:
                continue
            changed.append(f.name)
        return changed


class ChatRuntimeBuilder:
    """Constructs the runtime objects ChatAgent streams through."""

    def __init__(
        self,
        *,
        chat_id: str,
        services: ChatServices,
        auto_review_log: Any | None = None,
    ) -> None:
        self._chat_id = chat_id
        self._chat_store = services.chat_store
        self._workspace_store = services.workspace_store
        self._workspace_registry = services.workspace_registry
        self._message_store = services.message_store
        self._meta_store = services.chat_meta_store
        self._auth = services.auth
        self._settings = services.settings
        self._gateway_url = services.gateway_url
        self._session_factory = services.session_factory
        self._defaults_mcp = services.defaults_mcp
        # This chat's own connection to the desktop's hidden MCP host, reused
        # across rebuilds and released by close().
        self._desktop_toolset = (
            services.desktop_mcp.for_chat(chat_id) if services.desktop_mcp is not None else None
        )
        self._scratchpad = services.scratchpad
        # Optional per-chat auto-review log. Left unset the reviewer makes
        # its own (workspace file, or in memory when incognito); an embedder
        # that wants to read the decisions can supply one here.
        self._auto_review_log = auto_review_log
        # SDK sessions can't answer approval requests, so find-skills'
        # install isn't offered there.
        self._non_interactive = services.non_interactive
        self._bot_interactions = services.bot_interactions
        self._manager_service = services.manager_service
        self._plugins = services.plugins

    async def close(self) -> None:
        """Release this chat's desktop MCP connection (the chat agent is closing)."""
        if self._desktop_toolset is not None:
            await self._desktop_toolset.close()

    async def build(self, *, owner: Any) -> BuiltChatRuntime:
        chat = await self._chat_store.get_chat_by_id(self._chat_id)
        if is_manager_chat_id(self._chat_id) or chat.metadata.get("cairnly_internal_purpose") == "manager":
            if self._manager_service is None:
                raise PermissionError("Space Assistant is unavailable")
            from local_runtime.manager.agent import build_manager_runtime
            return await build_manager_runtime(self._manager_service, chat, owner)
        user_id, user_email = await self._auth.effective_identity(
            user_id=chat.user_id,
        )
        authenticated_cairnly_user = await self._auth.get_authenticated_user()
        if authenticated_cairnly_user is not None:
            authenticated_cairnly_user = dict(authenticated_cairnly_user)
        if authenticated_cairnly_user is not None:
            access_token = await self._auth.load_access_token()
            if access_token:
                authenticated_cairnly_user["_cairnly_access_token"] = access_token

        metadata = chat.metadata or {}
        extra = chat.extra or {}
        composer_prefs = normalize_composer_preferences(metadata.get("composer_preferences"))
        client_context = normalize_client_context(
            extra.get("client_context"),
            default_host_client=str(metadata.get("platform") or "other"),
        )

        llm_id = normalize_optional_identifier(composer_prefs.llm_id)
        if not llm_id:
            raise RuntimeError(
                "No LLM selected. Pick a model in the composer before sending a prompt."
            )
        harness_mode = resolve_mode(normalize_optional_identifier(composer_prefs.mode))

        workspace_id = await self._lookup_workspace_id()
        row = await self._workspace_store.get_required(workspace_id)
        workspace = await self._workspace_registry.get_or_create(
            workspace_id=workspace_id,
            workspace_root=Path(row.workspace_root),
            gateway_url=self._gateway_url,
            mcp_config_path=(Path(row.mcp_config_path) if row.mcp_config_path else None),
            user_data_dir=self._meta_store.data_root,
        )
        workspace.attach_chat_agent(self._chat_id, owner)

        # Recorded BEFORE anything below reads these for the build, and the
        # prompt, hooks and model are taken from this snapshot (see BuildInputs).
        plan_store = PlanStore(self._meta_store.data_root)
        inputs = await self._inputs(
            chat=chat,
            workspace_id=workspace_id,
            workspace=workspace,
            authenticated_cairnly_user=authenticated_cairnly_user,
            plan_store=plan_store,
        )

        scratchpad_scope = (
            await self._scratchpad.bind_chat(workspace_id, self._chat_id, refs=[])
            if self._scratchpad is not None
            else None
        )

        # Reuse the owner's existing backend when the workspace root is
        # unchanged, so its in-memory background-process registry survives a
        # rebuild (model/mode switch, invalidation). The backend is
        # mode-agnostic — execute is gated at the permission layer, not the
        # backend — so reusing it across rebuilds is correct; only a
        # workspace-root change forces a new one (the ChatAgent reaps the old).
        resolved_root = workspace.workspace_root.expanduser().resolve()
        existing_backend = getattr(owner, "_backend", None)
        if existing_backend is not None and Path(existing_backend.root_dir) == resolved_root:
            backend = existing_backend
        else:
            backend = build_backend(
                workspace.workspace_root,
                scratchpad=scratchpad_scope,
                artifact_root=chat_artifact_root(
                    self._meta_store.data_root, incognito=composer_prefs.incognito
                ),
            )
        global_memory_store = MarkdownMemoryStore(
            global_memory_dir(self._settings.resolved_data_dir)
        )
        provision_machine_memory(global_memory_store)
        memory_repository = ScopedMemoryRepository(
            global_store=global_memory_store,
            workspace_store=MarkdownMemoryStore(workspace.memory_root()),
        )
        llm_is_user_configured = await workspace.llm_registry.is_user_configured_model(
            llm_id,
            incognito=composer_prefs.incognito,
        )
        custom_recovery_fingerprint = (
            await workspace.llm_registry.custom_recovery_fingerprint(llm_id)
            if llm_is_user_configured else None
        )
        model, model_config = await workspace.llm_registry.build_model_with_config(
            llm_id,
            incognito=composer_prefs.incognito,
        )
        context_window = await workspace.llm_registry.get_context_window(
            llm_id,
            incognito=composer_prefs.incognito,
        )
        compact_threshold = inputs.context_compaction.compact_threshold(context_window)
        supports_image_input, supports_document_input = (
            await workspace.llm_registry.get_input_capabilities(
                llm_id,
                incognito=composer_prefs.incognito,
            )
        )
        # Pooled runtime-default toolsets: acquired here (async) and handed to
        # the sync capability builder as data. Best-effort — a defaults-pool
        # bug or dead endpoint must never fail a chat build. A failed
        # acquisition omits the defaults for this build: only the pool checks
        # that a server connects, so building one fresh here could hand the
        # agent a server whose first connect fails the turn. None (no pool,
        # as in tests) leaves the builder to construct them per build.
        runtime_default_mcp: list[tuple[str, Any, str | None]] | None = None
        if self._defaults_mcp is not None:
            try:
                acquired = await self._defaults_mcp.acquire(
                    authenticated_cairnly_user=authenticated_cairnly_user,
                    disabled_server_ids=set(composer_prefs.disabled_mcp_server_ids),
                    enabled_server_ids=set(
                        composer_prefs.enabled_runtime_default_mcp_server_ids
                    ),
                    # MR Hub's gateway bearer resolves per request, so a
                    # long-lived agent never holds a stale token.
                    cairnly_token_fetcher=self._auth.access_token_for,
                )
                runtime_default_mcp = [
                    (a.server_id, a.for_agent(), a.instructions) for a in acquired
                ]
            except Exception:
                runtime_default_mcp = []
                logger.warning(
                    "Pooled default MCP acquisition failed; omitting",
                    chat_id=self._chat_id,
                    exc_info=True,
                )
        # Enabled for this chat but not acquired (a connect failure, or the pool
        # raised): the agent retries these at a later turn, since the transport
        # fingerprint is the same whether or not the connection worked.
        expected_default_mcp = {server_id for server_id, _ in inputs.default_mcp}
        acquired_default_mcp = {server_id for server_id, _, _ in (runtime_default_mcp or [])}
        missing_default_mcp = sorted(expected_default_mcp - acquired_default_mcp)
        # The desktop's hidden browser-tool host. `acquire` already swallows
        # connect failures (no desktop attached, or a dead one) — this guard is
        # for a bug, which must never fail a chat build; it just means no
        # browser tools.
        desktop_mcp: list[tuple[str, Any, str | None]] | None = None
        if self._desktop_toolset is not None:
            try:
                desktop = await self._desktop_toolset.acquire(workspace_id=workspace_id)
                desktop_mcp = (
                    [(desktop.server_id, desktop.toolset, desktop.instructions)]
                    if desktop is not None
                    else []
                )
            except Exception:
                logger.warning(
                    "Desktop MCP acquisition failed; omitting",
                    chat_id=self._chat_id,
                    exc_info=True,
                )
        image_model_factory = None
        if not supports_image_input and model_config.image_assistance_model_id:
            image_model_id = model_config.image_assistance_model_id

            async def image_model_factory() -> Any:
                return await workspace.llm_registry.build_image_assistance_model(
                    image_model_id,
                    incognito=composer_prefs.incognito,
                )

        capabilities, permissions = build_capabilities(
            harness_mode,
            workspace_root=workspace.workspace_root,
            subagent_model=model,
            memory_repository=memory_repository,
            plan_store=plan_store,
            artifact_store=ArtifactStore(self._meta_store.data_root),
            meta_store=self._meta_store,
            message_store=self._message_store,
            workspace_id=workspace_id,
            chat_id=self._chat_id,
            context_window=context_window,
            compact_threshold=compact_threshold,
            llm_id=llm_id,
            supports_image_input=supports_image_input,
            image_model_factory=image_model_factory,
            supports_document_input=supports_document_input,
            authenticated_cairnly_user=authenticated_cairnly_user,
            user_timezone=self._settings.user_timezone,
            disabled_runtime_default_mcp_server_ids=set(composer_prefs.disabled_mcp_server_ids),
            runtime_default_mcp=runtime_default_mcp,
            desktop_mcp=desktop_mcp,
            enabled_runtime_default_mcp_server_ids=set(
                composer_prefs.enabled_runtime_default_mcp_server_ids
            ),
            auto_mode=composer_prefs.auto_mode,
            # Both were exposed on build_capabilities and never forwarded, so
            # in production the reviewer always ran on the main model and no
            # caller could supply a per-chat log. The model falls back to the
            # subagent model when unset, which is the previous behaviour made
            # explicit rather than accidental.
            auto_review_model=self._settings.auto_review_llm_id or None,
            auto_review_log=self._auto_review_log,
            incognito=composer_prefs.incognito,
            user_id=user_id,
            chat=chat,
            scratchpad_service=self._scratchpad,
            bot_interactions=self._bot_interactions,
            plugins=inputs.plugins,
        )
        # Per-chat reasoning effort applies to the main agent only, and per
        # run: the ChatAgent passes ``reasoning_profile.capability(level)`` as a
        # run capability, so it stays out of the subagent stack —
        # ``build_general_purpose_subagent`` builds its own Agent from its own
        # capability list and must not inherit this (cost) — and a thinking
        # level change applies on the next run without rebuilding the Agent.
        reasoning_profile = ReasoningProfile(
            llm_id=llm_id,
            incognito=composer_prefs.incognito,
            reasoning_levels=model_config.reasoning_levels,
            default_reasoning_effort=(
                model_config.default_reasoning_effort if model_config.supports_reasoning else None
            ),
        )

        # User hooks around tool calls. Added as a capability rather than a
        # toolset wrapper because the toolsets below are wrapped in several
        # places -- the console capability wraps its own -- and a hook that
        # covers only some of the tools is worse than none.
        hook_definitions = list(inputs.hooks)
        if hook_definitions:
            hooks_capability = HooksCapability(
                hook_definitions,
                session_id=self._chat_id,
                cwd=workspace.workspace_root,
                permission_mode=harness_mode,
                model=llm_id,
            )
            if hooks_capability.has_tool_hooks:
                capabilities.append(hooks_capability)
        prompt = self._compose_instructions(
            workspace=workspace,
            client_context=client_context,
            harness_mode=harness_mode,
            agents_md=inputs.agents_md,
            active_plan=inputs.active_plan,
            todo_list=offers_tool(capabilities, "write_todos"),
            extra_sections=[
                section for section in (inputs.handoff_section, inputs.sdk_instructions) if section
            ],
        )

        # Auto mode governs the console through the capability stack, but the
        # toolsets assembled here — workspace builtins, the MCP pools, skills —
        # have no approval layer of anyone's, so nothing would review them.
        # That is how a turn asking to *review* an MR merged it instead.
        auto_review = next(
            (
                reviewer
                for capability in capabilities
                if (reviewer := getattr(capability, "auto_review", None)) is not None
            ),
            None,
        )

        def guard(toolset: Any) -> Any:
            return guard_external_toolset(toolset, auto_review)

        toolsets: list[Any] = [guard(t) for t in workspace.get_builtin_toolsets()]
        for toolset in toolsets:
            reserve_tool_names(capabilities, toolset)
        # Per-chat disable: the composer's disabled_mcp_server_ids doubles as
        # config-pool aliases to omit from THIS chat's toolset (runtime-default ids in
        # the same list are handled separately by the defaults acquisition).
        # The shared pools stay connected for other chats.
        mcp_toolsets = workspace.mcp_toolsets(
            disabled_aliases=set(composer_prefs.disabled_mcp_server_ids)
        )
        toolsets.extend(guard(t) for t in mcp_toolsets)
        skills = workspace.capabilities.skills_toolset
        if skills is not None:
            reserve_tool_names(capabilities, skills)
            # find-skills' install script needs approval (or the auto
            # reviewer's yes); every other skill script runs as before.
            toolsets.append(guard(with_install_approval(skills, interactive=not self._non_interactive)))
        scheduler = await self._scheduler_toolset(workspace_id)
        if scheduler is not None:
            toolsets.append(guard(scheduler))
            reserve_tool_names(capabilities, scheduler)

        agent_kwargs: dict[str, Any] = {
            # Head first, everything chats share, then the per-chat tail, which
            # ChatContextLast keeps last: see SystemPromptParts for why the
            # order matters to the prompt cache.
            "instructions": prompt.as_agent_instructions(),
            "toolsets": toolsets,
            # Per-category budgets (pydantic-ai v2 drops `output_retries=`).
            "retries": {"tools": AGENT_RETRY_LIMIT, "output": AGENT_OUTPUT_RETRY_LIMIT},
            "output_type": [str, DeferredToolRequests],
            "deps_type": HarnessDeps,
        }

        agent = drop_unusable(
            lambda usable: Agent(model, capabilities=[*usable, ChatContextLast()], **agent_kwargs),
            capabilities,
        )

        await self._message_store.init_chat(
            workspace_id=workspace_id,
            chat_id=self._chat_id,
        )
        try:
            self._meta_store.load(workspace_id=workspace_id, chat_id=self._chat_id)
        except Exception:
            self._meta_store.init_chat(
                workspace_id=workspace_id,
                chat_id=self._chat_id,
            )

        return BuiltChatRuntime(
            workspace_id=workspace_id,
            workspace=workspace,
            user_id=user_id,
            user_email=user_email,
            inputs=inputs,
            client_context=client_context,
            composer_prefs=composer_prefs,
            llm_id=llm_id,
            llm_display_name=model_config.display_name or model_config.model_name,
            llm_is_user_configured=llm_is_user_configured,
            custom_recovery_fingerprint=custom_recovery_fingerprint,
            harness_mode=harness_mode,
            agent=agent,
            model=model,
            backend=backend,
            permissions=permissions,
            context_window=context_window,
            compact_threshold=compact_threshold,
            capabilities=capabilities,
            reasoning_profile=reasoning_profile,
            mcp_toolsets=mcp_toolsets,
            missing_default_mcp=missing_default_mcp,
            memory_repository=memory_repository,
            plan_store=plan_store,
            # The whole prompt as one string, for what rebuilds an Agent of its
            # own around it (the Daily Brief).
            instructions=str(prompt),
        )

    async def _scheduler_toolset(self, workspace_id: str) -> FunctionToolset[Any] | None:
        """This chat's scheduled-task tools, or None if it may not have them.

        Withheld from a scheduled run's own chat: a run able to schedule more
        runs is a loop with nobody watching it. The chat id is not only passed
        for that check -- it is the author stamped on tasks created here and
        the limit on which ones these tools may change, so this is the seam
        worth testing rather than build() as a whole.
        """
        if not await scheduler_tools_allowed(self._chat_id):
            return None
        return build_scheduler_toolset(workspace_id=workspace_id, chat_id=self._chat_id)

    async def read_inputs(self, *, workspace: Any) -> BuildInputs:
        """The current :class:`BuildInputs` — cheap reads only (the chat row,
        the cached auth session, the chat's meta and plan files, the hook files,
        the workspace's cached context files, the registry's cached lookups), so
        it can run before every turn."""
        chat = await self._chat_store.get_chat_by_id(self._chat_id)
        user = await self._auth.get_authenticated_user()
        return await self._inputs(
            chat=chat,
            workspace_id=await self._lookup_workspace_id(),
            workspace=workspace,
            authenticated_cairnly_user=dict(user) if user is not None else None,
            plan_store=PlanStore(self._meta_store.data_root),
        )

    async def _inputs(
        self,
        *,
        chat: Any,
        workspace_id: str,
        workspace: Any,
        authenticated_cairnly_user: Mapping[str, Any] | None,
        plan_store: PlanStore,
    ) -> BuildInputs:
        metadata = chat.metadata or {}
        extra = chat.extra or {}
        preferences = normalize_composer_preferences(metadata.get("composer_preferences"))
        client_context = normalize_client_context(
            extra.get("client_context"),
            default_host_client=str(metadata.get("platform") or "other"),
        )
        active_plan = self._load_active_plan_content(
            workspace_id=workspace_id, chat_id=self._chat_id, plan_store=plan_store
        )
        try:
            hooks = tuple(load_hooks(workspace.workspace_root))
        except Exception:
            hooks = ()
        return BuildInputs(
            workspace_id=workspace_id,
            workspace_root=str(workspace.workspace_root),
            authenticated_user_id=authenticated_cairnly_user_id_from_user(authenticated_cairnly_user),
            preferences_key=agent_build_key(preferences),
            client_context=client_context.model_dump_json(),
            handoff_section=handoff_prompt_section(metadata, str(workspace.workspace_root)),
            sdk_instructions=_sdk_instructions_from_metadata(metadata),
            agents_md=workspace.context_file_section(),
            active_plan=active_plan,
            hooks=hooks,
            default_mcp=self._default_mcp_fingerprints(preferences, authenticated_cairnly_user),
            model_fingerprint=await self._model_fingerprint(workspace, preferences),
            context_compaction=load_context_compaction_preferences(
                self._settings.resolved_data_dir
            ),
            preferences=preferences,
            plugins=(await asyncio.to_thread(self._plugins.snapshot) if self._plugins is not None else None),
        )

    def _default_mcp_fingerprints(
        self, preferences: ComposerPreferences, authenticated_cairnly_user: Mapping[str, Any] | None
    ) -> tuple[tuple[str, str], ...]:
        if self._defaults_mcp is None:
            return ()
        try:
            return tuple(
                sorted(
                    self._defaults_mcp.fingerprints(
                        authenticated_cairnly_user=authenticated_cairnly_user,
                        disabled_server_ids=set(preferences.disabled_mcp_server_ids),
                        enabled_server_ids=set(preferences.enabled_runtime_default_mcp_server_ids),
                        cairnly_token_fetcher=self._auth.access_token_for,
                    ).items()
                )
            )
        except Exception:
            logger.debug("Default MCP fingerprints unavailable", chat_id=self._chat_id, exc_info=True)
            return ()

    async def _model_fingerprint(self, workspace: Any, preferences: ComposerPreferences) -> str | None:
        llm_id = normalize_optional_identifier(preferences.llm_id)
        if not llm_id:
            return None
        try:
            return await asyncio.wait_for(
                workspace.llm_registry.build_fingerprint(llm_id, incognito=preferences.incognito),
                _MODEL_FINGERPRINT_TIMEOUT_SECONDS,
            )
        except Exception:
            logger.debug("Model fingerprint unavailable", chat_id=self._chat_id, exc_info=True)
            return None

    async def _lookup_workspace_id(self) -> str:
        async with self._session_factory() as session:
            result = await session.execute(
                select(ChatModel.workspace_id).where(ChatModel.id == self._chat_id)
            )
            ws_id = result.scalar_one_or_none()
        if not ws_id:
            raise RuntimeError(f"Chat {self._chat_id!r} has no workspace_id — cannot build agent.")
        return str(ws_id)

    def _compose_instructions(
        self,
        *,
        workspace: Any,
        client_context: Any,
        harness_mode: str,
        agents_md: str | None,
        active_plan: str | None,
        extra_sections: list[str],
        todo_list: bool = True,
    ) -> SystemPromptParts:
        """The system prompt, from values the caller already holds.

        ``agents_md``, ``active_plan`` and the extra sections come from the
        build's :class:`BuildInputs` snapshot, not a second read, so what the
        prompt says is exactly what the agent will later be compared against.
        The environment block stays a live read (see BuildInputs)."""
        environment = workspace.environment_block(client_context, machine_memory=True)
        # Only what is the same for every chat in a mode. Anything per chat (the
        # workspace root, the client) is in the environment block, which comes
        # last; a template that asked for it would fail here (StrictUndefined)
        # instead of putting a chat-specific line in front of the shared prompt.
        template_ctx: dict[str, object] = {"harness_mode": harness_mode, "todo_list": todo_list}
        identity = render_identity_prompt(**template_ctx)
        mode_prompt = render_mode_prompt(harness_mode, **template_ctx)
        # A plan that's still bound while the chat is in a mutating mode was
        # accepted (acceptance flips the chat out of plan mode); tell the model
        # implementation is underway so it continues instead of restarting.
        plan_accepted = active_plan is not None and harness_mode != "plan"
        return compose_system_prompt_parts(
            identity=identity,
            mode_prompt=mode_prompt,
            environment=environment,
            active_plan=active_plan,
            agents_md=agents_md,
            plan_accepted=plan_accepted,
            extra_sections=extra_sections or None,
        )

    def _load_active_plan_content(
        self,
        *,
        workspace_id: str,
        chat_id: str,
        plan_store: PlanStore,
    ) -> str | None:
        meta = self._meta_store.load(workspace_id=workspace_id, chat_id=chat_id)
        if not meta.active_plan:
            return None
        plan = plan_store.read(
            workspace_id=workspace_id,
            chat_id=chat_id,
            slug=meta.active_plan,
        )
        return plan.content if plan is not None else None
