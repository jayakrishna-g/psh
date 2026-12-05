"""Sub-agent capability helper wiring."""

from __future__ import annotations

import asyncio
from functools import partial
from typing import TYPE_CHECKING, Any

from local_runtime.harness.auto_review import (
    AutoReviewer,
    wrap_with_auto_review,
    wrap_with_injection_probe,
)
from local_runtime.harness.capabilities.console.capability import (
    HarnessConsoleCapability,
)
from local_runtime.harness.capabilities.core.capability import (
    ToolErrorShield,
    ToolRetryFloorCapability,
)
from local_runtime.harness.capabilities.image import ImageCapability, ImageModelFactory
from local_runtime.harness.capabilities.personalization import (
    PersonalizationCapability,
)
from local_runtime.harness.capabilities.scratchpad.capability import (
    ScratchpadCapability,
)
from local_runtime.harness.capabilities.subagent import foreground
from local_runtime.harness.capabilities.subagent.approval import SubAgentApprovalToolset
from local_runtime.harness.capabilities.subagent.capability import (
    SubAgentInternalsCapability,
)
from local_runtime.harness.capabilities.subagent.context import SubAgentContextManagerCapability
from local_runtime.harness.capabilities.subagent.events import (
    emit_for_delegation,
    mark_delegation_launched,
)
from local_runtime.harness.capabilities.subagent.ownership import (
    SubAgentChildren,
    _run_children,
    _turn_children,
)
from local_runtime.harness.capabilities.subagent.runner import build_runtime_subagent
from local_runtime.harness.capabilities.subagent.tool_surface import (
    CHECK_SUBAGENT_TOOL,
    SUBAGENT_TOOL,
    DelegationToolset,
)
from local_runtime.harness.capabilities.time import TimeCapability
from local_runtime.harness.context_tokens import count_runtime_context_tokens
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.modes import HarnessMode
from local_runtime.harness.permissions import PermissionEvaluator
from pydantic_ai import DeferredToolRequests, RunContext
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.models import Model
from pydantic_ai.toolsets import AbstractToolset, FunctionToolset
from subagents_pydantic_ai import SubAgentCapability
from subagents_pydantic_ai.prompts import (
    DEFAULT_GENERAL_PURPOSE_DESCRIPTION,
    SUBAGENT_SYSTEM_PROMPT,
    get_subagent_system_prompt,
)
from subagents_pydantic_ai.types import SubAgentConfig, TaskStatus

if TYPE_CHECKING:
    from pydantic_ai import AgentRunResult, RunContext
    from pydantic_ai.agent.abstract import AgentInstructions
    from pydantic_ai.capabilities import ValidatedToolArgs, WrapRunHandler, WrapToolExecuteHandler
    from pydantic_ai.messages import ToolCallPart
    from pydantic_ai.tools import ToolDefinition
    from subagents_pydantic_ai import TaskHandle, TaskManager

STOPPED_BY_USER = (
    "The user stopped this subagent before it finished. Do not restart it unless "
    "the user asks."
)


def build_subagent_toolsets(
    permissions: PermissionEvaluator | None = None,
    # Keyword-only: `time` and `auto_review` are both optional and adjacent, so
    # a positional call silently swaps them -- which is exactly what happened
    # while merging these two signatures. The call site comment asked callers
    # to be careful; this stops them having to be.
    *,
    time: TimeCapability | None = None,
    image_support: bool = False,
    auto_review: AutoReviewer | None = None,
    mode: HarnessMode = "plan",
) -> list[object]:
    """Foreground commands follow the parent mode and share its Auto reviewer and budget.

    Nested command approvals use the in-tool prompt bridge because the child
    runner cannot resume DeferredToolRequests.
    """
    effective_permissions = permissions
    if mode == "plan":
        effective_permissions = (
            permissions.for_read_only_execute()
            if permissions is not None
            else PermissionEvaluator([], read_only_execute=True)
        )
    elif mode != "dangerous-edit" and effective_permissions is None:
        effective_permissions = PermissionEvaluator([])
    console = HarnessConsoleCapability(
        mode=mode,
        image_support=image_support,
        include_execute=True,
        include_background=False,
        hide_mutating_tools=True,
        permissions=effective_permissions,
    )
    toolsets: list[object] = []
    console_toolset = console.get_toolset()
    if console_toolset is not None:
        toolsets.append(SubAgentApprovalToolset(_guard(console_toolset, auto_review)))
    if time is not None:
        time_toolset = time.get_toolset()
        if time_toolset is not None:
            toolsets.append(_guard(time_toolset, auto_review))
    return toolsets


def workspace_root_toolset() -> FunctionToolset[HarnessDeps]:
    """No tools: tells a subagent where its commands run.

    The parent reads the workspace root in its Environment section; a
    subagent's prompt has none, and the shell tools don't name it.
    """

    def workspace_root(ctx: RunContext[HarnessDeps]) -> str | None:
        root = getattr(ctx.deps.backend, "root_dir", None)
        return f"Workspace root, where commands and relative paths start: {root}" if root else None

    return FunctionToolset[HarnessDeps](instructions=workspace_root)


def _guard(toolset: AbstractToolset, auto_review: AutoReviewer | None) -> AbstractToolset:
    """Apply both auto-mode layers to a sub-agent toolset.

    Same order as the orchestrator's console: the probe innermost so it sees
    each tool's own result, auto review outermost so it grades the call.
    """

    if auto_review is None:
        return toolset
    return wrap_with_auto_review(wrap_with_injection_probe(toolset), auto_review)


class RuntimeSubAgentCapability(SubAgentCapability):
    """Own delegated work for one parent run, in every permission mode."""

    def __post_init__(self) -> None:
        build_toolsets = self.toolsets_factory

        def launch_toolsets(deps: HarnessDeps) -> list[Any]:
            toolsets = build_toolsets(deps) if build_toolsets is not None else []
            # Upstream builds these last, immediately before it runs the child.
            mark_delegation_launched()
            return toolsets

        self.toolsets_factory = launch_toolsets
        super().__post_init__()
        self._delegation_toolset = None

    def get_toolset(self) -> AbstractToolset[Any] | None:
        toolset = super().get_toolset()
        if toolset is None:
            return None
        if self._delegation_toolset is None:
            self._delegation_toolset = DelegationToolset(toolset)
        return self._delegation_toolset

    def get_instructions(self) -> AgentInstructions[Any] | None:
        configs = list(self.subagents or [])

        def instructions(ctx: RunContext[Any]) -> str:
            return get_subagent_system_prompt(configs).replace(
                "the `task` tool", f"the `{SUBAGENT_TOOL}` tool"
            )

        return instructions

    async def wrap_run(self, ctx: RunContext[Any], *, handler: WrapRunHandler) -> AgentRunResult[Any]:
        # A chat turn holds the children of its top-level runs across approval
        # pauses. A nested run, or one outside a turn, owns its own.
        turn = None if _run_children.get() is not None else _turn_children.get()
        children = turn if turn is not None else SubAgentChildren()
        children.parent_finished = False
        if self.task_manager is not None:
            # An approval resume may run on a rebuilt agent.
            children.share_registry(self.task_manager)
        token = _run_children.set(children)
        paused = False
        try:
            result = await handler()
            if isinstance(result.output, DeferredToolRequests):
                # The turn resumes after the approval and waits then. Without a
                # turn, nothing could resume these children, so they stop.
                paused = turn is not None
                return result
            children.detach_monitored(
                getattr(ctx.deps, "task_listener", None), getattr(ctx.deps, "chat_id", None)
            )
            children.finish_parent()
            # Keep the turn stream open while delegated work is still emitting.
            await children.wait()
            return result
        finally:
            _run_children.reset(token)
            if not paused:
                await children.cancel()

    async def wrap_tool_execute(self, ctx: RunContext[HarnessDeps], *, call: ToolCallPart, tool_def: ToolDefinition, args: ValidatedToolArgs, handler: WrapToolExecuteHandler) -> Any:
        children = _run_children.get()
        task_manager = self.task_manager
        if tool_def.name != SUBAGENT_TOOL or children is None or task_manager is None:
            return await handler(args)
        started = set(task_manager.tasks)
        try:
            # Every child goes through the registry; the wait below makes it
            # behave like a foreground call for as long as it is waited for.
            result = await handler({**args, "mode": "async"})
        finally:
            # Upstream registers an async child before the tool returns, so the
            # parent owns it before it can reach its final answer.
            launched = task_manager.tasks.keys() - started
            for task_id in launched:
                children.track(task_manager.tasks[task_id], task_manager, task_id)
        if len(launched) != 1:
            # Upstream rejected the delegation with an error string.
            return result
        return await self._wait_in_foreground(ctx, call, task_manager, children, launched.pop())

    async def _wait_in_foreground(self, ctx: RunContext[HarnessDeps], call: ToolCallPart, task_manager: TaskManager, children: SubAgentChildren, task_id: str) -> str:
        deps = ctx.deps
        listener = getattr(deps, "task_listener", None)
        chat_id = getattr(deps, "chat_id", None)
        task = task_manager.tasks[task_id]
        handle = task_manager.get_handle(task_id)
        assert handle is not None  # every task the manager tracks has one
        record = foreground.begin(
            task_id,
            chat_id,
            can_background=bool(listener is not None and listener.available and chat_id),
        )
        try:
            await emit_for_delegation(task_id, call.tool_call_id, handle, {
                "kind": "foreground",
                "can_background": record.can_background,
                "background_in": record.background_in(),
                "background_at": (
                    record.started_at + record.timeout if record.timeout is not None else None
                ),
            })
            outcome = await foreground.wait_for_outcome(record, task)
            if outcome == "finished":
                return _finished_result(handle, task)
            question = handle.pending_question if outcome == "question" else None
            question_id = getattr(handle, "question_id", None) if question is not None else None
            await emit_for_delegation(
                task_id, call.tool_call_id, handle, {"kind": "handed_off", "reason": outcome}
            )
            children.detach(task_id)
            assert listener is not None  # a handoff needs can_background, which needs it
            listener.listen_many(
                chat_id,
                deps.backend,
                [task_id],
                task_managers=deps.task_managers,
                delivered_question=question_id,
            )
            record.handed_off = True
            return _handoff_result(task_id, question)
        finally:
            foreground.end(record)


def _finished_result(handle: TaskHandle, task: asyncio.Task[Any]) -> str:
    # A stop can land while the child handles another error, which then
    # records it as failed; the asyncio task still shows the cancel request.
    if task.cancelled() or task.cancelling() or handle.status == TaskStatus.CANCELLED:
        return STOPPED_BY_USER
    if handle.status == TaskStatus.COMPLETED:
        return handle.result or ""
    return f"Error executing task: {handle.error}"


def _handoff_result(task_id: str, question: str | None) -> str:
    if question is not None:
        return (
            f"Subagent {task_id} asks: {question}\n\nReply with answer_subagent(task_id="
            f'"{task_id}", answer=...). It waits in the background for your answer, and you '
            "will be notified when it finishes or asks again."
        )
    return (
        f"Subagent {task_id} continues in the background. You will be notified when it "
        f'finishes, fails, is stopped or asks a question. {CHECK_SUBAGENT_TOOL}("{task_id}") reads '
        "its progress."
    )


class AutoReviewedSubAgentCapability(RuntimeSubAgentCapability):
    """``SubAgentCapability`` with both ends of the handoff guarded.

    Delegation is where an agent can put work somewhere less watched, so the
    ``subagent`` call is classified on the way out — with ``review_all``, because
    this toolset has no approval layer whose judgement could be relaxed and
    would otherwise go entirely ungraded. Results are probed on the way back,
    because a sub-agent's report re-enters the orchestrator's context and is
    therefore another place hostile content can arrive.

    The sub-agent's own actions are graded inline by the reviewer threaded
    through ``build_subagent_toolsets``, rather than re-read as a batch when it
    returns. Each action is judged against the request it was serving, at the
    moment it happens — which is what lets the shared denial budget stop a
    sub-agent that is looping, instead of discovering it afterwards.
    """

    def __init__(self, *args: Any, auto_review: AutoReviewer | None = None, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._auto_review = auto_review

    def get_toolset(self) -> AbstractToolset[Any] | None:
        toolset = super().get_toolset()
        if toolset is None or self._auto_review is None:
            return toolset
        return wrap_with_auto_review(
            wrap_with_injection_probe(toolset),
            self._auto_review,
            review_all=True,
        )


def build_general_purpose_subagent(
    *,
    subagent_model: str | Model | None,
    context_window: int | None,
    compact_threshold: float,
    supports_image_input: bool = False,
    image_model_factory: ImageModelFactory | None = None,
    personalization: bool = True,
) -> SubAgentConfig:
    """Mirror the package default general-purpose config with tracing hooks.

    ``personalization``: apply the user's tone and custom instructions, as the
    main agent does while the personalization plugin is on.
    """

    # Subagents inherit the already-filtered run scope through HarnessDeps, so
    # they can see the permitted projection. No service is supplied here:
    # restricted child runs never receive the publication tool.
    capabilities: list[AbstractCapability[Any]] = [
        ScratchpadCapability(),
        *([PersonalizationCapability()] if personalization else []),
        SubAgentInternalsCapability(),
        ToolRetryFloorCapability(),
        ToolErrorShield(),
    ]
    if subagent_model is not None:
        capabilities.append(
            SubAgentContextManagerCapability(
                summarization_model=subagent_model,
                max_tokens=context_window,
                max_tool_output_tokens=10_000,
                compress_threshold=compact_threshold,
                token_counter=count_runtime_context_tokens,
            )
        )
    capabilities.append(
        ImageCapability(
            supports_image_input=supports_image_input, image_model_factory=image_model_factory
        )
    )
    return SubAgentConfig(
        name="general-purpose",
        description=DEFAULT_GENERAL_PURPOSE_DESCRIPTION,
        instructions=SUBAGENT_SYSTEM_PROMPT,
        can_ask_questions=True,
        agent_kwargs={"capabilities": capabilities},
        agent_factory=partial(build_runtime_subagent, default_model=subagent_model),
    )
