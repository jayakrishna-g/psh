"""The runtime-wide collaborators every chat agent is built with."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from cairnly_sdk.chat import ChatService

from local_runtime.auth.facade import AuthFacade
from local_runtime.chatlifecycle.publisher import ChatLifecyclePublisher
from local_runtime.chatlifecycle.snapshot import ChatLifecycleSnapshotReader
from local_runtime.harness.task_listener import BackgroundTaskListener
from local_runtime.persistence.chat.chat_metadata import ChatMetadataFileStore as ChatMetaStore
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.persistence.chat.request_recovery import RecoveryStore
from local_runtime.persistence.sql.chat_store import SqliteChatStore
from local_runtime.persistence.sql.workspace_store import WorkspaceStore
from local_runtime.plugins.manager import PluginManager
from local_runtime.scratchpad.service import ScratchpadService
from local_runtime.settings import RuntimeSettings, get_settings

if TYPE_CHECKING:
    from local_runtime.bots.interactions import BotInteractions
    from local_runtime.manager.service import ManagerService
    from local_runtime.persistence.sql.steering_queue_store import SqliteSteeringQueueStore


@dataclass(frozen=True, kw_only=True)
class ChatServices:
    """What ``SessionManager`` shares with each ``ChatAgent`` it creates.

    The agent passes the same bundle to its ``ChatRuntimeBuilder``, so none
    of these is threaded through constructor by constructor.

    Everything optional has a default, so a test can build an agent from a
    few fakes: a bare bundle reads the cached global settings, and its agent
    publishes lifecycle events to a private event app.
    """

    chat_store: SqliteChatStore
    chat_service: ChatService
    workspace_store: WorkspaceStore
    workspace_registry: Any  # WorkspaceRegistry
    message_store: MessageStore
    chat_meta_store: ChatMetaStore
    auth: AuthFacade
    gateway_url: str | None
    session_factory: Any
    settings: RuntimeSettings = field(default_factory=get_settings)
    lifecycle_publisher: ChatLifecyclePublisher | None = None
    lifecycle_snapshot_reader: ChatLifecycleSnapshotReader | None = None
    # Tells clients of a composer change the runtime made (ChatPreferencesPublisher).
    preferences_publisher: Any | None = None
    defaults_mcp: Any | None = None  # DefaultsPoolManager
    desktop_mcp: Any | None = None  # DesktopMcpHost
    scratchpad: ScratchpadService | None = None
    bot_interactions: BotInteractions | None = None
    # SDK sessions can't answer approval requests.
    non_interactive: bool = False
    plugins: PluginManager | None = None
    recovery_store: RecoveryStore | None = None
    # Identifies this runtime process as the owner of the model requests it
    # checkpoints; ``None`` gives each agent its own.
    recovery_owner: str | None = None
    # How a recovering request waits for the model connection to come back.
    recovery_wait: Callable[[float], Awaitable[None]] = asyncio.sleep
    task_listener: BackgroundTaskListener | None = None
    steering_queue: SqliteSteeringQueueStore | None = None
    # Pushes a background task's start/exit to the task poll immediately.
    task_change: Callable[[str], None] | None = None
    manager_service: ManagerService | None = None
    # What a compaction should keep beyond the summarizer's own prompt: the
    # chat's goal while one is running (SessionManager owns that).
    compaction_focus: Callable[[], Awaitable[str | None]] | None = None
    # Whether a goal is running the chat right now (SessionManager owns that
    # too). Its turns are unattended, so questions time out as in Auto mode.
    goal_running: Callable[[], bool] | None = None

