"""Runtime run policy for upstream-compiled child agents."""
import asyncio
import uuid
from dataclasses import dataclass
from functools import partial
from typing import Any, cast

import httpx2
from local_runtime.chat.connection_wait import ModelConnectionWait
from local_runtime.chat.constants import LONG_RUNNING_USAGE_LIMITS
from local_runtime.chat.recovery_coordinator import endpoint_reachable
from local_runtime.chat.request_recovery import ModelRequestRecovery
from local_runtime.harness.capabilities.subagent.events import (
    _current_subagent_description,
    _current_subagent_handle,
    _current_subagent_task_id,
    emit_subagent,
)
from local_runtime.harness.capabilities.subagent.ownership import _run_children
from local_runtime.llm.retry_transport import (
    LlmHttpRetryEvent,
    LlmHttpRetryObserverEvent,
    observe_llm_http_retries,
)
from pydantic_ai import Agent, ModelRequestContext, RunContext
from pydantic_ai.capabilities import WrapModelRequestHandler
from pydantic_ai.messages import ModelResponse
from pydantic_ai.models import Model
from subagents_pydantic_ai.toolset import _compile_subagent
from subagents_pydantic_ai.types import SubAgentConfig

connection_wait_sleep = asyncio.sleep
# The parent's turn stays open while a child waits, so the wait is bounded.
CHILD_CONNECTION_WAIT_SECONDS = 600.0


async def _child_status(payload: dict) -> None:
    await emit_subagent({"kind": "task_status", **payload})


class _SubAgentRequestRecovery(ModelRequestRecovery):
    async def wrap_model_request(self, ctx: RunContext[Any], *, request_context: ModelRequestContext, handler: WrapModelRequestHandler) -> ModelResponse:
        await emit_subagent({"kind": "request_started"})
        try:
            return await super().wrap_model_request(
                ctx, request_context=request_context, handler=handler
            )
        except Exception:
            await emit_subagent({"kind": "request_rollback"})
            raise

    @property
    def has_wrap_run_event_stream(self) -> bool:
        # Children aggregate their model stream in request(), which also emits
        # subagent tracing. Parent chat rollback events would force the SDK onto
        # request_stream() and bypass that path.
        return False


class _ChildConnection(ModelConnectionWait):
    """Report a child's transport retries and when the retried send leaves."""

    def __init__(self) -> None:
        super().__init__(
            probe=endpoint_reachable,
            sleep=connection_wait_sleep,
            emit=_child_status,
            max_wait=CHILD_CONNECTION_WAIT_SECONDS,
        )
        self.retrying = False

    async def observe_retry(self, event: LlmHttpRetryObserverEvent) -> None:
        # The child's recovery capability consumes these events. Forwarding them
        # to the chat observer would mark the parent's transport budget as
        # exhausted.
        if isinstance(event, LlmHttpRetryEvent):
            self.retrying = True
            await _child_status(
                {
                    "status": "retrying",
                    "message": f"Retrying {event.retry_number}/{event.max_retries}…",
                    "retry_attempt": event.retry_number,
                    "max_retries": event.max_retries,
                }
            )

    async def before_send(self, request: httpx2.Request, attempt: int) -> bool:
        waited = await super().before_send(request, attempt)
        # A retry happens within one model request, so no request_started
        # follows it. The retried send is the child running again.
        if self.retrying and not waited:
            await _child_status({"status": "running"})
        self.retrying = False
        return waited


@dataclass
class _ChildRunResult:
    """A child's run result as subagents-pydantic-ai 0.2.x expects it.

    Its async delegation path still calls ``result.usage()``. pydantic-ai v2
    made ``usage`` a property, so that call raised and every async child was
    recorded as failed. Every other attribute reads through to the run result.
    """

    _result: Any

    def __getattr__(self, name: str) -> Any:
        return getattr(self._result, name)

    def usage(self) -> Any:
        return self._result.usage


@dataclass
class _RuntimeSubAgent:
    agent: Agent
    name: str

    async def run(self, *args: Any, **kwargs: Any) -> Any:
        # The upstream runner doesn't pass usage limits. Match the parent rather
        # than unexpectedly terminating useful work at the SDK's 50 requests.
        kwargs.setdefault("usage_limits", LONG_RUNNING_USAGE_LIMITS)
        # The compiled agent is reused by sibling tasks. Recovery state must be
        # fresh per run, and only retry model nodes, never completed commands.
        connection = _ChildConnection()
        kwargs["capabilities"] = [
            *(kwargs.get("capabilities") or []),
            _SubAgentRequestRecovery(allow_fallback=False, connection_wait=connection),
        ]
        deps = kwargs.get("deps")
        state = getattr(deps, "_subagent_state", {}) or {}
        owner = _run_children.get()
        if owner is not None and state.get("task_manager") and state.get("task_id"):
            # Upstream checks this hook before its own async ask_parent wait.
            state["ask_callback"] = partial(owner.ask, state["task_manager"], state["task_id"])
        task_id = state.get("task_id") or _current_subagent_task_id.get() or uuid.uuid4().hex[:8]
        task_token = _current_subagent_task_id.set(task_id)
        manager = state.get("task_manager")
        handle = manager.get_handle(task_id) if manager is not None else None
        handle_token = _current_subagent_handle.set(handle)
        if handle is not None:
            model_name = getattr(self.agent.model, "model_name", None)
            if isinstance(model_name, str):
                handle.model_name = model_name
            # The parent's short label; upstream's description is the prompt.
            handle.label = _current_subagent_description.get()
        try:
            await emit_subagent(
                {
                    "kind": "task_started",
                    "description": _current_subagent_description.get()
                    or (str(args[0]) if args else ""),
                    "subagent_type": self.name,
                }
            )
            try:
                with observe_llm_http_retries(connection.observe_retry):
                    result = await self.agent.run(*args, **kwargs)
            except asyncio.CancelledError:
                await emit_subagent({"kind": "task_aborted"})
                raise
            except Exception as error:
                await emit_subagent(
                    {"kind": "task_error", "error": f"{type(error).__name__}: {error}"}
                )
                raise
            await emit_subagent({"kind": "task_completed", "output": str(result.output)})
            return _ChildRunResult(result)
        finally:
            _current_subagent_handle.reset(handle_token)
            _current_subagent_task_id.reset(task_token)


def build_runtime_subagent(
    config: SubAgentConfig, *, default_model: str | Model | None
) -> _RuntimeSubAgent:
    # Retain upstream construction (especially ask_parent and configured tools).
    # Strip our factory to avoid recursively re-entering this hook. Delegation
    # tests exercise this private package boundary against the locked version.
    upstream_config = config.copy()
    upstream_config.pop("agent_factory", None)
    # The private upstream helper is typed for a default model and an object
    # agent; it takes None (the config names one) and builds an Agent.
    compiled = _compile_subagent(upstream_config, cast("str | Model", default_model))
    return _RuntimeSubAgent(cast(Agent, compiled.agent), config["name"])
