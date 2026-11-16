"""Agent dependencies container.

Exposes the workspace ``backend`` the console tools use, and satisfies
``subagents_pydantic_ai.SubAgentDepsProtocol`` via ``subagents`` + a
``clone_for_subagent`` method so the Task tool can spawn isolated child runs
with bounded nesting.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from local_runtime.schemas.customization import CustomizationSettings
from local_runtime.scratchpad.schema import ScratchpadRunScope

if TYPE_CHECKING:
    from local_runtime.harness.backend import SandboxedLocalBackend
    from local_runtime.harness.task_listener import BackgroundTaskListener


@dataclass
class HarnessDeps:
    """Deps for an Agent wired with console tools and sub-agents.

    - ``backend`` — the Chat's workspace-scoped ``SandboxedLocalBackend``.
    - ``subagents`` — compiled subagent instances keyed by name (populated
      lazily by ``SubAgentCapability``). Must be a mutable dict; the
      capability re-uses the same instance across tool calls within a run.
    - ``user_id`` / ``user_email`` / ``chat_id`` / ``message_id`` — forwarded
      to MCP tools via ``process_tool_call`` so servers like MR Hub can load
      the caller's GitLab token.
    """

    backend: SandboxedLocalBackend
    subagents: dict[str, Any] = field(default_factory=dict)
    # Manifest-authorized Scratchpad projection for the current model run.
    # The Chat runtime replaces this scope on every turn so dynamic
    # instructions never capture stale branch references.
    scratchpad: ScratchpadRunScope | None = None
    # User-level response preferences loaded once at the start of each run.
    # Keeping these in deps makes an existing Agent observe Settings changes on
    # the next turn without mutating its static system instructions.
    personalization: CustomizationSettings | None = None
    user_id: str | None = None
    user_email: str | None = None
    chat_id: str | None = None
    message_id: str | None = None
    task_listener: BackgroundTaskListener | None = None
    task_managers: tuple[Any, ...] = ()
    # (request messages, *, history=the run's message history) -> request messages
    steering: Callable[..., Awaitable[list[Any]]] | None = None
    steering_history: list[Any] | None = None

    def clone_for_subagent(self, max_depth: int = 0) -> HarnessDeps:
        """Build a sibling deps instance for a spawned subagent.

        Shared (by reference): ``backend`` and the manifest-authorized
        ``scratchpad`` projection. The child sees the same filesystem sandbox
        and only the references already selected for the parent run.

        Isolated (fresh): ``subagents`` dict — ``max_depth <= 0`` means
        the child can't spawn grandchildren, so we hand it an empty dict;
        positive depths pass the existing dict so deeper nesting works.
        Task notifications stay with the parent; children do not inherit its
        listener transport.
        """
        return HarnessDeps(
            backend=self.backend,
            subagents={} if max_depth <= 0 else self.subagents,
            scratchpad=self.scratchpad,
            personalization=self.personalization,
            user_id=self.user_id,
            user_email=self.user_email,
            chat_id=self.chat_id,
            message_id=self.message_id,
        )
