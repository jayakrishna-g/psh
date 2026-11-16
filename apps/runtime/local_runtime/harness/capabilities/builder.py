"""Builder for the standard runtime harness capability stack."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING, Any

from local_runtime.bots.interactions import BotInteractions
from local_runtime.customization.context_compaction import DEFAULT_COMPACT_THRESHOLD
from local_runtime.harness.auto_review import (
    AutoReviewLog,
    build_auto_reviewer,
    guard_external_toolset,
    narrow_for_auto_mode,
)
from local_runtime.harness.capabilities.artifact.capability import ArtifactsCapability
from local_runtime.harness.capabilities.artifact.provider import ArtifactsCapabilityContext
from local_runtime.harness.capabilities.artifact.render import (
    DESKTOP_ARTIFACT_RENDER_TOOL,
    DesktopArtifactRenderer,
)
from local_runtime.harness.capabilities.bots import BotsCapability
from local_runtime.harness.capabilities.console.capability import (
    HarnessConsoleCapability,
)
from local_runtime.harness.capabilities.core.capability import (
    RequestUsageEventCapability,
    ToolErrorShield,
    ToolRetryFloorCapability,
)
from local_runtime.harness.capabilities.core.events import emit_context_usage_nowait
from local_runtime.harness.capabilities.image import ImageCapability, ImageModelFactory
from local_runtime.harness.capabilities.inline_html import InlineHtmlCapability
from local_runtime.harness.capabilities.memory.provider import MemoryCapabilityContext
from local_runtime.harness.capabilities.personalization import (
    PersonalizationCapability,
)
from local_runtime.harness.capabilities.plan.provider import PlanCapabilityContext
from local_runtime.harness.capabilities.registry import get_harness_capability
from local_runtime.harness.capabilities.runtime_mcp.capability import (
    RuntimeDefaultMCPCapability,
)
from local_runtime.harness.capabilities.scratchpad.capability import (
    ScratchpadCapability,
)
from local_runtime.harness.capabilities.subagent.artifact_reviewer import (
    build_artifact_reviewer_subagent,
)
from local_runtime.harness.capabilities.subagent.capability import (
    SubAgentTracingCapability,
)
from local_runtime.harness.capabilities.subagent.profiles import load_workspace_subagents
from local_runtime.harness.capabilities.subagent.provider import (
    AutoReviewedSubAgentCapability,
    RuntimeSubAgentCapability,
    build_general_purpose_subagent,
    build_subagent_toolsets,
    workspace_root_toolset,
)
from local_runtime.harness.capabilities.time import TimeCapability
from local_runtime.harness.capabilities.todo.provider import TodoCapabilityContext
from local_runtime.harness.capabilities.transcript import TranscriptCapability
from local_runtime.harness.capabilities.web.provider import WebCapabilityContext
from local_runtime.harness.context_manager import DurableContextManagerCapability
from local_runtime.harness.context_tokens import count_runtime_context_tokens
from local_runtime.harness.modes import HarnessMode, ModeProfile, resolve_profile
from local_runtime.harness.permissions import PermissionEvaluator, load_permissions
from local_runtime.mcp.defaults import build_runtime_default_mcp_capabilities
from local_runtime.memory import MarkdownMemoryStore, ScopedMemoryRepository
from local_runtime.persistence.artifact.artifact_store import ArtifactStore
from local_runtime.persistence.chat.chat_metadata import ChatMetadataFileStore as ChatMetaStore
from local_runtime.persistence.chat.chat_plans import ChatPlanFileStore as PlanStore
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.scratchpad.service import ScratchpadService
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.models import Model
from pydantic_ai.toolsets import FilteredToolset

if TYPE_CHECKING:
    from local_runtime.harness.auto_review.reviewer import AutoReviewer, ReviewModel

_MAX_SUBAGENT_DEPTH = 2
_DESKTOP_MCP_IMAGE_TOOL_NAMES = frozenset({"browser_screenshot"})
# Desktop tools the runtime calls itself and the model never sees: it reaches
# them through a runtime tool (``view_artifact``).
_DESKTOP_MCP_INTERNAL_TOOL_NAMES = frozenset({DESKTOP_ARTIFACT_RENDER_TOOL})


@dataclass(frozen=True)
class CapabilityBuildContext:
    mode: str | None
    workspace_root: Path | None = None
    subagent_model: str | Model | None = None
    context_window: int | None = None
    # Fraction of ``context_window`` at which history is compacted
    # (customization/context_compaction.py); subagents use the same one.
    compact_threshold: float = DEFAULT_COMPACT_THRESHOLD
    llm_id: str | None = None
    supports_image_input: bool = False
    image_model_factory: ImageModelFactory | None = None
    supports_document_input: bool = False
    memory_repository: ScopedMemoryRepository | None = None
    # Compatibility for SDK/tests that still provide one workspace store.
    memory_store: MarkdownMemoryStore | None = None
    plan_store: PlanStore | None = None
    artifact_store: ArtifactStore | None = None
    meta_store: ChatMetaStore | None = None
    message_store: MessageStore | None = None
    workspace_id: str | None = None
    chat_id: str | None = None
    authenticated_zod_user: Mapping[str, Any] | None = None
    user_timezone: str | None = None
    disabled_runtime_default_mcp_server_ids: set[str] | None = None
    # Pre-acquired pooled default toolsets [(server_id, toolset, instructions)].
    # None -> legacy per-build construction (sync callers/tests); a list —
    # even an empty one — means the pooled acquisition already ran.
    runtime_default_mcp: list[tuple[str, Any, str | None]] | None = None
    # Pre-acquired pooled desktop-host toolset, same shape. Always pooled (no
    # legacy fallback): None/empty simply means "no desktop attached".
    desktop_mcp: list[tuple[str, Any, str | None]] | None = None
    enabled_runtime_default_mcp_server_ids: set[str] | None = None

    todo_context: TodoCapabilityContext | None = None
    scratchpad_service: ScratchpadService | None = None
    # Auto mode: a review model stands in for the user on approvals it judges
    # routine. Off unless the user turned it on for this run.
    auto_mode: bool = False
    # Model the reviewer runs on. Deliberately separate from the main model so
    # a cheap, fast one can grade a large one; falls back to ``subagent_model``.
    auto_review_model: str | Model | ReviewModel | None = None
    # Collects what ran unattended so the session can show it afterwards.
    auto_review_log: AutoReviewLog | None = None
    # Incognito chats keep the auto-review log in memory instead of writing it
    # into the workspace.
    incognito: bool = False
    bot_interactions: BotInteractions | None = None


@dataclass(frozen=True)
class CapabilityBuildResult:
    capabilities: list[AbstractCapability[Any]]
    permissions: PermissionEvaluator | None


@dataclass
class HarnessCapabilityBuilder:
    """Fluent builder for runtime harness capabilities."""

    context: CapabilityBuildContext
    permissions_loader: Callable[[Path | None], PermissionEvaluator] = load_permissions
    profile: ModeProfile = field(init=False)
    permissions: PermissionEvaluator | None = field(default=None, init=False)
    capabilities: list[AbstractCapability[Any]] = field(default_factory=list, init=False)
    # Broad allow rules auto mode declined to inherit, for the session to show.
    auto_mode_dropped_rules: list[Any] = field(default_factory=list, init=False)

    def __post_init__(self) -> None:
        self.profile = resolve_profile(self.context.mode)
        if self.profile.use_permission_evaluator:
            self.permissions = self.permissions_loader(self.context.workspace_root)

    def add_console(self) -> HarnessCapabilityBuilder:
        auto_review = self._build_auto_reviewer()
        permissions = self.permissions
        if auto_review is not None:
            # Entering auto mode narrows the allowlist: a broad `execute:
            # npm run* → allow` was written for a session the user was
            # watching, and carrying it into an unattended run means the
            # classifier never sees those calls at all. Narrow rules survive
            # unchanged; only `allow` is ever dropped, so this can only make
            # the session stricter. The user's file is not rewritten.
            permissions, dropped = narrow_for_auto_mode(permissions)
            self.auto_mode_dropped_rules = dropped
            if dropped and getattr(auto_review, "audit", None) is not None:
                # Otherwise this list went nowhere: the session behaved more
                # strictly than the user's own rules and never said so.
                auto_review.audit.note(
                    "baseline_narrowed",
                    f"auto mode did not inherit {len(dropped)} broad allow rule(s)",
                    {
                        "dropped": ", ".join(
                            f"{d.rule.tool}:{d.rule.pattern} ({d.reason})" for d in dropped
                        )
                    },
                )
        self.capabilities.append(
            HarnessConsoleCapability(
                mode=self.profile.name,
                include_execute=self.profile.include_execute,
                include_background=self.profile.include_background,
                hide_mutating_tools=self.profile.hide_mutating_tools,
                require_write_approval=self.profile.require_write_approval,
                require_execute_approval=self.profile.require_execute_approval,
                image_support=self._can_see_images(),
                document_support=self.context.supports_document_input,
                permissions=(
                    permissions.for_read_only_execute()
                    if self.profile.name == "plan" and permissions is not None
                    else permissions
                ),
                auto_review=auto_review,
            )
        )
        return self

    def _console_auto_reviewer(self) -> AutoReviewer | None:
        """The reviewer the console capability is already using, if any.

        Looked up rather than rebuilt so sub-agents share its budget and
        ledger; a second reviewer would mean a second budget, and delegating
        would launder a run that had already spent its first.
        """

        for capability in self.capabilities:
            reviewer = getattr(capability, "auto_review", None)
            if reviewer is not None:
                return reviewer
        return None

    def _build_auto_reviewer(self) -> AutoReviewer | None:
        """The session reviewer, or ``None`` when auto mode must not run.

        Requires a permission evaluator: auto mode only relaxes approvals the
        evaluator would have asked for, so in ``dangerous-edit`` — which loads
        no evaluator and asks for nothing — there is nothing to relax and
        wrapping would only add a model call per tool.
        """

        if not self.context.auto_mode or self.permissions is None:
            return None
        return build_auto_reviewer(
            enabled=True,
            workspace_root=self.context.workspace_root,
            review_model=self.context.auto_review_model or self.context.subagent_model,
            log=self.context.auto_review_log,
            incognito=self.context.incognito,
        )

    def add_todo(self) -> HarnessCapabilityBuilder:
        self.capabilities.extend(
            get_harness_capability("todo").build(
                self.context.todo_context or TodoCapabilityContext()
            )
        )
        return self

    def add_scratchpad(self) -> HarnessCapabilityBuilder:
        if self.context.scratchpad_service is None:
            return self
        self.capabilities.append(ScratchpadCapability())
        return self

    def add_time(self) -> HarnessCapabilityBuilder:
        # A read-only current_time tool for every agent.
        self.capabilities.append(TimeCapability(user_timezone=self.context.user_timezone))
        return self

    def add_transcript(self) -> HarnessCapabilityBuilder:
        message_store, workspace_id, chat_id = (
            self.context.message_store, self.context.workspace_id, self.context.chat_id,
        )
        if message_store is None or workspace_id is None or chat_id is None:
            return self

        async def segments() -> list[Path]:
            return await message_store.transcript_files(workspace_id=workspace_id, chat_id=chat_id)

        self.capabilities.append(TranscriptCapability(segments=segments))
        return self

    def add_web(self) -> HarnessCapabilityBuilder:
        self.capabilities.extend(get_harness_capability("web").build(WebCapabilityContext()))
        return self

    def add_memory(self) -> HarnessCapabilityBuilder:
        self.capabilities.extend(
            get_harness_capability("memory").build(
                MemoryCapabilityContext(
                    repository=self.context.memory_repository,
                    store=self.context.memory_store,
                    writable=not self.profile.hide_mutating_tools,
                )
            )
        )
        return self

    def add_plan(self) -> HarnessCapabilityBuilder:
        self.capabilities.extend(
            get_harness_capability("plan").build(
                PlanCapabilityContext(
                    workspace_id=self.context.workspace_id,
                    chat_id=self.context.chat_id,
                    plan_store=self.context.plan_store,
                    meta_store=self.context.meta_store,
                    message_store=self.context.message_store,
                    expose_writer=self.profile.expose_plan_writer,
                )
            )
        )
        return self

    def add_artifacts(self) -> HarnessCapabilityBuilder:
        # Artifacts are files the agent writes, edits and then looks at in the
        # desktop app, which also shows them to the user. So they are offered
        # only where all of that works: in a chat (not SDK or test agents),
        # outside plan mode, with the desktop app attached to draw them (not
        # the CLI on its own, nor an SSH runtime, which the desktop app does
        # not serve), and not incognito, since an artifact outlives its chat.
        context = self.context
        desktop = next(iter(context.desktop_mcp or []), None)
        if (
            context.artifact_store is None
            or context.chat_id is None
            or context.mode == "plan"
            or context.incognito
            or desktop is None
        ):
            return self
        self.capabilities.extend(
            get_harness_capability("artifacts").build(
                ArtifactsCapabilityContext(
                    workspace_id=context.workspace_id,
                    chat_id=context.chat_id,
                    artifact_store=context.artifact_store,
                    renderer=DesktopArtifactRenderer(desktop[1]),
                    can_see_images=self._can_see_images(),
                    # The reviewer is a subagent: it exists when subagents do.
                    review=self.context.subagent_model is not None,
                )
            )
        )
        return self

    def add_inline_html(self) -> HarnessCapabilityBuilder:
        # Inline pages are drawn by the desktop app inside the chat, so they
        # are offered in a chat with the desktop attached. They write nothing
        # and live in the chat's history, so plan mode and incognito keep them.
        context = self.context
        desktop = next(iter(context.desktop_mcp or []), None)
        if context.chat_id is None or desktop is None:
            return self
        self.capabilities.append(
            InlineHtmlCapability(
                renderer=DesktopArtifactRenderer(desktop[1]),
                can_see_images=self._can_see_images(),
            )
        )
        return self

    def _can_see_images(self) -> bool:
        """Whether the model can look at an image, itself or through ``ask_image``."""
        return self.context.supports_image_input or self.context.image_model_factory is not None

    def add_personalization(self) -> HarnessCapabilityBuilder:
        self.capabilities.append(PersonalizationCapability())
        return self

    def add_usage_and_retry(self) -> HarnessCapabilityBuilder:
        self.capabilities.extend(
            [
                RequestUsageEventCapability(),
                ToolRetryFloorCapability(retry_floor=3),
            ]
        )
        return self

    def add_runtime_default_mcp(self) -> HarnessCapabilityBuilder:
        prebuilt = self.context.runtime_default_mcp
        if prebuilt is None:
            # Legacy path: construct fresh per-build toolsets (sync callers).
            prebuilt = build_runtime_default_mcp_capabilities(
                authenticated_zod_user=self.context.authenticated_zod_user,
                disabled_server_ids=self.context.disabled_runtime_default_mcp_server_ids,
                enabled_server_ids=self.context.enabled_runtime_default_mcp_server_ids,
            )
        auto_review = self._console_auto_reviewer()
        for server_id, toolset, instructions in prebuilt:
            self.capabilities.append(
                RuntimeDefaultMCPCapability(
                    server_id=str(getattr(toolset, "id", None) or server_id),
                    # Nothing asks before an MCP tool runs, so without this
                    # they bypass auto mode entirely — mr-hub's `merge_mr`
                    # included.
                    toolset=guard_external_toolset(toolset, auto_review),
                    instructions=instructions,
                )
            )
        return self

    def add_hidden_desktop_mcp(self) -> HarnessCapabilityBuilder:
        """The desktop's hidden browser-tool host.

        Pooled and acquired upstream (async, by the chat runtime builder) and
        handed here as data — there is no legacy per-build fallback, because a
        transport must come from the global pool that owns its lifecycle and
        rotation. No desktop (or an unreachable one) simply means no toolset.
        """
        hidden = _DESKTOP_MCP_INTERNAL_TOOL_NAMES
        if not self._can_see_images():
            hidden = hidden | _DESKTOP_MCP_IMAGE_TOOL_NAMES
        for server_id, toolset, instructions in self.context.desktop_mcp or []:
            capability_toolset = FilteredToolset(
                toolset,
                filter_func=lambda _ctx, tool: tool.name not in hidden,
            )
            self.capabilities.append(
                RuntimeDefaultMCPCapability(
                    server_id=str(getattr(toolset, "id", None) or server_id),
                    toolset=guard_external_toolset(
                        capability_toolset, self._console_auto_reviewer()
                    ),
                    instructions=instructions,
                )
            )
        return self

    def add_subagents(self) -> HarnessCapabilityBuilder:
        if self.context.subagent_model is None:
            return self

        # Sub-agents get the read-only current_time tool (added by add_time
        # earlier in the stack); it degrades to absent if missing.
        time_cap = next(
            (c for c in self.capabilities if isinstance(c, TimeCapability)),
            None,
        )
        # The same reviewer object as the console's, deliberately: one denial
        # budget and one payload ledger for the whole run, so delegating cannot
        # reset either.
        auto_review = self._console_auto_reviewer()
        # Keyword arguments throughout: `time`, `auto_review` and
        # `image_support` are all optional and adjacent, and passing them
        # positionally silently swaps them.
        # Reuse the console's narrowed permission view too. Sharing only the
        # reviewer would let a broad allow rule bypass command review in children.
        subagent_permissions = next(
            (c.permissions for c in self.capabilities if isinstance(c, HarnessConsoleCapability)),
            self.permissions,
        )
        subagent_toolsets = build_subagent_toolsets(
            subagent_permissions,
            time=time_cap,
            mode=self.profile.name,
            auto_review=auto_review,
            image_support=(
                self.context.supports_image_input or self.context.image_model_factory is not None
            ),
        )
        # A reviewer can look at artifacts but never change them: it gets the
        # read-only view tools, and only where the desktop can render.
        artifacts = next(
            (c for c in self.capabilities if isinstance(c, ArtifactsCapability)), None
        )
        review_toolset = artifacts.get_review_toolset() if artifacts is not None else None
        if review_toolset is not None:
            subagent_toolsets.append(review_toolset)
        subagent_toolsets.append(workspace_root_toolset())
        subagent_capability = (
            RuntimeSubAgentCapability
            if auto_review is None
            else partial(AutoReviewedSubAgentCapability, auto_review=auto_review)
        )
        self.capabilities.append(
            subagent_capability(
                default_model=self.context.subagent_model,
                include_general_purpose=False,
                subagents=[
                    build_general_purpose_subagent(
                        subagent_model=self.context.subagent_model,
                        context_window=self.context.context_window,
                        compact_threshold=self.context.compact_threshold,
                        supports_image_input=self.context.supports_image_input,
                        image_model_factory=self.context.image_model_factory,
                    ),
                    *(
                        [
                            build_artifact_reviewer_subagent(
                                subagent_model=self.context.subagent_model,
                                context_window=self.context.context_window,
                                compact_threshold=self.context.compact_threshold,
                                supports_image_input=self.context.supports_image_input,
                                image_model_factory=self.context.image_model_factory,
                            )
                        ]
                        if review_toolset is not None
                        else []
                    ),
                    *load_workspace_subagents(
                        self.context.workspace_root,
                        subagent_model=self.context.subagent_model,
                        context_window=self.context.context_window,
                        compact_threshold=self.context.compact_threshold,
                        supports_image_input=self.context.supports_image_input,
                        image_model_factory=self.context.image_model_factory,
                    ),
                ],
                max_nesting_depth=_MAX_SUBAGENT_DEPTH,
                toolsets_factory=lambda _deps: list(subagent_toolsets),
            )
        )
        self.capabilities.append(SubAgentTracingCapability())
        self.capabilities.append(
            DurableContextManagerCapability(
                summarization_model=self.context.subagent_model,
                max_tokens=self.context.context_window,
                compress_threshold=self.context.compact_threshold,
                token_counter=count_runtime_context_tokens,
                on_usage_update=_build_context_usage_callback(
                    context_window=self.context.context_window,
                    llm_id=self.context.llm_id,
                    harness_mode=self.profile.name,
                    compact_threshold=self.context.compact_threshold,
                ),
            )
        )
        return self

    def add_bots(self) -> HarnessCapabilityBuilder:
        account_id = str((self.context.authenticated_zod_user or {}).get("id") or "")
        if self.context.bot_interactions is not None and account_id:
            self.capabilities.append(BotsCapability(
                service=self.context.bot_interactions, account_id=account_id,
                allow_requests=not self.profile.hide_mutating_tools,
                require_approval=self.profile.name != "dangerous-edit",
                auto_review=self._console_auto_reviewer(),
            ))
        return self

    def add_tool_error_shield(self) -> HarnessCapabilityBuilder:
        self.capabilities.append(ToolErrorShield())
        return self

    def add_image(self) -> HarnessCapabilityBuilder:
        self.capabilities.append(
            ImageCapability(
                supports_image_input=self.context.supports_image_input,
                image_model_factory=self.context.image_model_factory,
            )
        )
        return self

    def add_standard_stack(self) -> HarnessCapabilityBuilder:
        return (
            self.add_console()
            .add_scratchpad()
            .add_time()
            .add_todo()
            .add_web()
            .add_memory()
            .add_plan()
            .add_artifacts()
            .add_inline_html()
            .add_transcript()
            .add_personalization()
            .add_usage_and_retry()
            .add_runtime_default_mcp()
            .add_bots()
            .add_hidden_desktop_mcp()
            .add_subagents()
            .add_tool_error_shield()
            .add_image()
        )

    def build(self) -> CapabilityBuildResult:
        return CapabilityBuildResult(
            capabilities=list(self.capabilities),
            permissions=self.permissions,
        )


def _build_context_usage_callback(
    *,
    context_window: int | None,
    llm_id: str | None,
    harness_mode: HarnessMode,
    compact_threshold: float,
) -> Callable[..., None]:
    def _on_usage_update(
        pct: float, total: int, max_tokens: int, threshold: float | None = None
    ) -> None:
        # ``threshold`` is the capability's effective one: the configured share,
        # raised above what every request carries (RuntimeContextManagerCapability).
        effective = compact_threshold if threshold is None else threshold
        window = int(context_window or max_tokens or 0) or None
        fraction = (float(total) / float(window)) if window else None
        payload: dict[str, Any] = {
            "type": "context_usage",
            "context_tokens_estimate": max(0, int(total)),
            "context_window": window,
            "source": "pydantic_summarization",
            "llm_id": llm_id,
            "harness_mode": harness_mode,
            "compact_threshold": effective,
            "will_compact": bool(fraction is not None and fraction >= effective),
        }
        if fraction is not None:
            payload["context_fraction"] = fraction
        emit_context_usage_nowait(payload)

    return _on_usage_update
