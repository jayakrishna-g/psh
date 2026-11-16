"""SQLAlchemy ORM models — single source of truth for the database schema.

These models are internal to the infrastructure layer. The domain boundary
uses framework Pydantic types (Chat, ChatMessage) and domain models
(WorkspaceRow). Conversion happens in the store implementations.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from sqlalchemy import (
    Boolean,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    UniqueConstraint,
)
from sqlalchemy.dialects.sqlite import JSON
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship

from local_runtime.schemas.scheduler import (
    ChatMode,
    DeliveryMode,
    PermissionMode,
    RunOutcome,
    ScheduleType,
    TaskStatus,
)


class Base(DeclarativeBase):
    pass


class RuntimeMetadataModel(Base):
    __tablename__ = "runtime_metadata"

    key: Mapped[str] = mapped_column(String, primary_key=True)
    value: Mapped[str] = mapped_column(String, nullable=False)
    updated_at: Mapped[str] = mapped_column(String, nullable=False, default=lambda: datetime.now(UTC).isoformat())


class BotRequestModel(Base):
    """Durable agent bot requests, with delivery receipts when available."""

    __tablename__ = "bot_request"
    account_id: Mapped[str] = mapped_column(String, primary_key=True)
    request_id: Mapped[str] = mapped_column(String, primary_key=True)
    bot_id: Mapped[str] = mapped_column(String, nullable=False)
    revision: Mapped[str] = mapped_column(String, nullable=False)
    prompt: Mapped[str] = mapped_column(String, nullable=False)
    message_id: Mapped[str | None] = mapped_column(String, nullable=True)
    created_at: Mapped[int] = mapped_column(Integer, nullable=False)


class BotTurnModel(Base):
    """Account-scoped conversations with configured chat completions bots."""

    __tablename__ = "bot_turn"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    account_id: Mapped[str] = mapped_column(String, nullable=False)
    bot_id: Mapped[str] = mapped_column(String, nullable=False)
    binding_id: Mapped[str] = mapped_column(String, nullable=False)
    request_id: Mapped[str] = mapped_column(String, nullable=False)
    user_text: Mapped[str] = mapped_column(String, nullable=False)
    assistant_text: Mapped[str] = mapped_column(String, nullable=False, default="")
    status: Mapped[str] = mapped_column(String, nullable=False)
    error_code: Mapped[str | None] = mapped_column(String, nullable=True)
    owner_id: Mapped[str] = mapped_column(String, nullable=False)
    version: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[int] = mapped_column(Integer, nullable=False)
    updated_at: Mapped[int] = mapped_column(Integer, nullable=False)
    protocol_state: Mapped[str | None] = mapped_column(String, nullable=True)
    __table_args__ = (
        UniqueConstraint("account_id", "bot_id", "binding_id", "request_id", name="uq_bot_turn_request"),
        Index("idx_bot_turn_history", "account_id", "bot_id", "binding_id", "id"),
        Index("idx_bot_turn_status", "status", "owner_id"),
        {"sqlite_autoincrement": True},
    )


# ---------------------------------------------------------------------------
# Workspace
# ---------------------------------------------------------------------------

class WorkspaceModel(Base):
    __tablename__ = "workspace"

    id: Mapped[str] = mapped_column(String, primary_key=True)
    workspace_root: Mapped[str] = mapped_column(String, nullable=False)
    workspace_key: Mapped[str | None] = mapped_column(String, nullable=True)
    worktree: Mapped[Any] = mapped_column(JSON, nullable=True)
    cwd: Mapped[str | None] = mapped_column(String, nullable=True)
    client_context: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    mcp_config_path: Mapped[str | None] = mapped_column(String, nullable=True)
    created_at: Mapped[str] = mapped_column(String, nullable=False, default=lambda: datetime.now(UTC).isoformat())
    updated_at: Mapped[str] = mapped_column(String, nullable=False, default=lambda: datetime.now(UTC).isoformat(), onupdate=lambda: datetime.now(UTC).isoformat())
    last_accessed_at: Mapped[str] = mapped_column(String, nullable=False, default=lambda: datetime.now(UTC).isoformat())

    chats: Mapped[list[ChatModel]] = relationship("ChatModel", back_populates="workspace", cascade="all, delete-orphan")

    # Note: The COALESCE-based unique index is created via raw DDL after
    # create_all(), since SQLAlchemy can't express function-based unique
    # constraints in the ORM. See session.py:init_tables().


class WorkspaceAliasModel(Base):
    """A workspace ID that was folded into another one.

    Folding deletes the duplicate row, but clients may still hold its ID (a
    Space persists the IDs it lists). The alias lets the runtime answer
    "moved to X" instead of "not found", so a client can follow its chats.
    """

    __tablename__ = "workspace_alias"

    source_id: Mapped[str] = mapped_column(String, primary_key=True)
    target_id: Mapped[str] = mapped_column(String, nullable=False, index=True)
    created_at: Mapped[str] = mapped_column(String, nullable=False, default=lambda: datetime.now(UTC).isoformat())


# ---------------------------------------------------------------------------
# Chat
# ---------------------------------------------------------------------------

class ChatModel(Base):
    __tablename__ = "chat"

    id: Mapped[str] = mapped_column(String, primary_key=True)
    user_id: Mapped[str] = mapped_column(String, nullable=False)
    workspace_id: Mapped[str | None] = mapped_column(String, ForeignKey("workspace.id", ondelete="CASCADE"), nullable=True)
    title: Mapped[str | None] = mapped_column(String, nullable=True)
    status: Mapped[str] = mapped_column(String, nullable=False, default="active")
    is_pinned: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    metadata_: Mapped[dict[str, Any]] = mapped_column("metadata", JSON, nullable=False, default=dict)
    extra: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    created_at: Mapped[str] = mapped_column(String, nullable=False, default=lambda: datetime.now(UTC).isoformat())
    updated_at: Mapped[str] = mapped_column(String, nullable=False, default=lambda: datetime.now(UTC).isoformat(), onupdate=lambda: datetime.now(UTC).isoformat())

    workspace: Mapped[WorkspaceModel | None] = relationship("WorkspaceModel", back_populates="chats")
    segments: Mapped[list[ChatSegmentModel]] = relationship("ChatSegmentModel", back_populates="chat", cascade="all, delete-orphan")
    queued_prompts: Mapped[list[PromptQueueModel]] = relationship(
        "PromptQueueModel", back_populates="chat", cascade="all, delete-orphan"
    )

    __table_args__ = (
        Index("idx_chat_user_updated", "user_id", "updated_at"),
        Index("idx_chat_workspace", "workspace_id", "updated_at"),
    )


# ---------------------------------------------------------------------------
# ChatSegment — index row for a JSONL segment file on disk
# ---------------------------------------------------------------------------

class ChatSegmentModel(Base):
    """Index row for one JSONL segment file under the chat's data folder.

    Bodies live on disk at
    ``<data-root>/workspaces/<workspace_id>/chats/<chat_id>/<path>``.
    The index never stores message bodies — only enough to locate files
    and know whether a segment opens with a compaction summary.
    """

    __tablename__ = "chat_segment"

    chat_id: Mapped[str] = mapped_column(String, ForeignKey("chat.id", ondelete="CASCADE"), primary_key=True)
    seq: Mapped[int] = mapped_column(Integer, primary_key=True)
    path: Mapped[str] = mapped_column(String, nullable=False)
    first_line_kind: Mapped[str] = mapped_column(String, nullable=False)
    context_info: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True, default=dict)
    is_active: Mapped[int | None] = mapped_column(Integer, nullable=True, default=0)
    created_at: Mapped[str] = mapped_column(String, nullable=False, default=lambda: datetime.now(UTC).isoformat())

    chat: Mapped[ChatModel] = relationship("ChatModel", back_populates="segments")


# ---------------------------------------------------------------------------
# Prompt queue — durable FIFO items waiting behind an active chat turn
# ---------------------------------------------------------------------------

class SteeringQueueModel(Base):
    """Messages awaiting a model-request boundary, independent of turn FIFO."""

    __tablename__ = "steering_queue"
    id: Mapped[str] = mapped_column(String, primary_key=True)
    chat_id: Mapped[str] = mapped_column(String, ForeignKey("chat.id", ondelete="CASCADE"), nullable=False)
    sequence: Mapped[int] = mapped_column(Integer, nullable=False)
    payload: Mapped[Any] = mapped_column(JSON, nullable=False)
    state: Mapped[str] = mapped_column(String, nullable=False, default="pending")
    created_at: Mapped[str] = mapped_column(String, nullable=False)
    __table_args__ = (Index("idx_steering_queue_chat_sequence", "chat_id", "sequence"),)


class BackgroundTaskModel(Base):
    """Background work a Runtime process was running, so a later one can tell.

    Background shells and handed-off subagents live in Runtime memory. A row
    records each one while it runs; on startup, rows a previous process left
    running were interrupted by that restart (``reason`` crash or shutdown).
    """

    __tablename__ = "background_task"
    id: Mapped[str] = mapped_column(String, primary_key=True)
    chat_id: Mapped[str] = mapped_column(String, ForeignKey("chat.id", ondelete="CASCADE"), nullable=False)
    task_id: Mapped[str] = mapped_column(String, nullable=False)
    kind: Mapped[str] = mapped_column(String, nullable=False)  # shell | subagent
    # Shell IDs restart with each backend; the tool call identifies the work.
    tool_call_id: Mapped[str | None] = mapped_column(String, nullable=True)
    label: Mapped[str] = mapped_column(String, nullable=False)
    pid: Mapped[int | None] = mapped_column(Integer, nullable=True)
    start_marker: Mapped[str | None] = mapped_column(String, nullable=True)
    boot_id: Mapped[str] = mapped_column(String, nullable=False)
    state: Mapped[str] = mapped_column(String, nullable=False)  # running | ended | interrupted
    reason: Mapped[str | None] = mapped_column(String, nullable=True)  # crash | shutdown, once interrupted
    exit_code: Mapped[int | None] = mapped_column(Integer, nullable=True)
    monitored: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    notified: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    # A crashed Runtime's shell can outlive it; it is reported, never killed.
    still_running: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    started_at: Mapped[float] = mapped_column(Float, nullable=False)
    ended_at: Mapped[float | None] = mapped_column(Float, nullable=True)
    __table_args__ = (
        Index("idx_background_task_chat", "chat_id"),
        Index("idx_background_task_state", "state", "boot_id"),
    )


class PromptQueueModel(Base):
    __tablename__ = "prompt_queue"

    id: Mapped[str] = mapped_column(String, primary_key=True)
    chat_id: Mapped[str] = mapped_column(
        String, ForeignKey("chat.id", ondelete="CASCADE"), nullable=False
    )
    sequence: Mapped[int] = mapped_column(Integer, nullable=False)
    payload: Mapped[Any] = mapped_column(JSON, nullable=False)
    state: Mapped[str] = mapped_column(String, nullable=False, default="queued")
    claimed_at: Mapped[str | None] = mapped_column(String, nullable=True)
    stream_id: Mapped[str | None] = mapped_column(String, nullable=True)
    created_at: Mapped[str] = mapped_column(
        String, nullable=False, default=lambda: datetime.now(UTC).isoformat()
    )

    chat: Mapped[ChatModel] = relationship("ChatModel", back_populates="queued_prompts")

    __table_args__ = (
        UniqueConstraint("chat_id", "sequence", name="uq_prompt_queue_chat_sequence"),
        Index("idx_prompt_queue_chat_sequence", "chat_id", "sequence"),
    )


# ---------------------------------------------------------------------------
# Scheduler — workspace-scoped scheduled tasks; each run executes as a chat
# ---------------------------------------------------------------------------

class ScheduledTaskModel(Base):
    __tablename__ = "scheduled_task"

    id: Mapped[str] = mapped_column(String, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(
        String, ForeignKey("workspace.id", ondelete="CASCADE"), nullable=False
    )
    title: Mapped[str] = mapped_column(String, nullable=False)
    prompt: Mapped[str] = mapped_column(String, nullable=False)
    schedule_type: Mapped[ScheduleType] = mapped_column(String, nullable=False)
    interval_seconds: Mapped[int | None] = mapped_column(Integer, nullable=True)
    cron_expression: Mapped[str | None] = mapped_column(String, nullable=True)
    execute_at: Mapped[str | None] = mapped_column(String, nullable=True)
    timezone: Mapped[str | None] = mapped_column(String, nullable=True)  # IANA name the schedule is evaluated in
    # Model override for run chats; null = inherit the workspace's most
    # recently used model.
    llm_id: Mapped[str | None] = mapped_column(String, nullable=True)
    # Harness mode for the run's chat ("edit" / "plan" / "dangerous-edit");
    # null inherits whatever the workspace last used.
    permission_mode: Mapped[PermissionMode | None] = mapped_column(String, nullable=True)
    # With permission_mode "edit", a review model approves each action instead
    # of a person — the posture that lets a run both act and finish unattended.
    auto_mode: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    # The name the client shows for the workspace. The runtime has no label of
    # its own, and an exploration workspace's path is a bare UUID.
    workspace_label: Mapped[str | None] = mapped_column(String, nullable=True)
    # The two notification channels are independent: `delivery` gates the hosted
    # notification, `notify_desktop` the native desktop notification.
    delivery: Mapped[DeliveryMode] = mapped_column(String, nullable=False, default="notify")
    notify_desktop: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    # active | paused | completed (one-time fired) | failed (auto-paused)
    status: Mapped[TaskStatus] = mapped_column(String, nullable=False, default="active")
    execution_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    last_run_at: Mapped[str | None] = mapped_column(String, nullable=True)
    last_chat_id: Mapped[str | None] = mapped_column(String, nullable=True)
    # The chat this task was scheduled *from*, as opposed to the one its last
    # run created. No foreign key: a task outlives the conversation that
    # started it, so deleting that chat must not cascade the schedule away.
    source_chat_id: Mapped[str | None] = mapped_column(String, nullable=True)
    # Give this task's runs a checkout of their own instead of the workspace
    # folder itself, so a run that writes files never edits what a person is
    # working on. One worktree per task, made on the first run that needs it
    # and reused by every run after, so a run can see what the last one did.
    worktree_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    # Branch every run's worktree checks out. Created from `worktree_base_ref`
    # on first use; null names a branch after the task.
    worktree_branch: Mapped[str | None] = mapped_column(String, nullable=True)
    # What the branch is created from — a branch, tag or commit; null is HEAD.
    worktree_base_ref: Mapped[str | None] = mapped_column(String, nullable=True)
    # The worktree's workspace row, once one has been made. A column rather
    # than a plain lookup so the task can say where its runs land without
    # scanning every registration.
    worktree_workspace_id: Mapped[str | None] = mapped_column(String, nullable=True)
    # Where a run works: "new" (a chat per run), "same" (this task's own chat,
    # appended to on every run) or "branch" (a fork of the previous run's).
    chat_mode: Mapped[ChatMode] = mapped_column(String, nullable=False, default="new")
    next_run_at: Mapped[str | None] = mapped_column(String, nullable=True)
    consecutive_failures: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    last_error: Mapped[str | None] = mapped_column(String, nullable=True)
    last_error_at: Mapped[str | None] = mapped_column(String, nullable=True)
    created_at: Mapped[str] = mapped_column(String, nullable=False, default=lambda: datetime.now(UTC).isoformat())
    updated_at: Mapped[str] = mapped_column(String, nullable=False, default=lambda: datetime.now(UTC).isoformat(), onupdate=lambda: datetime.now(UTC).isoformat())

    runs: Mapped[list[ScheduledTaskRunModel]] = relationship(
        "ScheduledTaskRunModel", back_populates="task", cascade="all, delete-orphan"
    )

    __table_args__ = (
        Index("idx_scheduled_task_workspace", "workspace_id"),
        Index("idx_scheduled_task_status", "status"),
    )


class ScheduledTaskRunModel(Base):
    """One execution of a scheduled task.

    Deliberately thin: the chat created for the run is the full record of
    what happened, so this row only carries identity, timing, and outcome.
    """

    __tablename__ = "scheduled_task_run"

    id: Mapped[str] = mapped_column(String, primary_key=True)
    task_id: Mapped[str] = mapped_column(
        String, ForeignKey("scheduled_task.id", ondelete="CASCADE"), nullable=False
    )
    chat_id: Mapped[str | None] = mapped_column(String, nullable=True)
    started_at: Mapped[str] = mapped_column(String, nullable=False, default=lambda: datetime.now(UTC).isoformat())
    finished_at: Mapped[str | None] = mapped_column(String, nullable=True)
    # running | success | error | skipped_missed | cancelled
    outcome: Mapped[RunOutcome] = mapped_column(String, nullable=False, default="running")
    error: Mapped[str | None] = mapped_column(String, nullable=True)
    # Bounded event log: [{"at", "kind", "message"}, ...]
    detail: Mapped[Any] = mapped_column(JSON, nullable=True)

    task: Mapped[ScheduledTaskModel] = relationship("ScheduledTaskModel", back_populates="runs")

    __table_args__ = (
        Index("idx_scheduled_task_run_task", "task_id", "started_at"),
    )


# ---------------------------------------------------------------------------
# Daily Brief — per-user source preferences and generated daily artifacts
# ---------------------------------------------------------------------------

class DailyBriefSettingsModel(Base):
    __tablename__ = "daily_brief_settings"

    user_id: Mapped[str] = mapped_column(String, primary_key=True)
    config: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    created_at: Mapped[str] = mapped_column(
        String, nullable=False, default=lambda: datetime.now(UTC).isoformat()
    )
    updated_at: Mapped[str] = mapped_column(
        String,
        nullable=False,
        default=lambda: datetime.now(UTC).isoformat(),
        onupdate=lambda: datetime.now(UTC).isoformat(),
    )


class DailyBriefArtifactModel(Base):
    __tablename__ = "daily_brief_artifact"

    user_id: Mapped[str] = mapped_column(String, primary_key=True)
    brief_date: Mapped[str] = mapped_column(String, primary_key=True)
    locale: Mapped[str] = mapped_column(String, primary_key=True)
    payload: Mapped[Any] = mapped_column(JSON, nullable=False)
    input_digest: Mapped[str] = mapped_column(String, nullable=False)
    llm_id: Mapped[str] = mapped_column(String, nullable=False)
    generated_at: Mapped[str] = mapped_column(String, nullable=False)
    created_at: Mapped[str] = mapped_column(
        String, nullable=False, default=lambda: datetime.now(UTC).isoformat()
    )
    updated_at: Mapped[str] = mapped_column(
        String,
        nullable=False,
        default=lambda: datetime.now(UTC).isoformat(),
        onupdate=lambda: datetime.now(UTC).isoformat(),
    )

    __table_args__ = (
        Index("idx_daily_brief_artifact_user_date", "user_id", "brief_date"),
    )


# ---------------------------------------------------------------------------
# AuthToken
# ---------------------------------------------------------------------------

class AuthTokenModel(Base):
    __tablename__ = "auth_token"

    id: Mapped[str] = mapped_column(String, primary_key=True)
    provider: Mapped[str] = mapped_column(String, nullable=False)
    data: Mapped[Any] = mapped_column(JSON, nullable=False)
    created_at: Mapped[str] = mapped_column(String, nullable=False, default=lambda: datetime.now(UTC).isoformat())
    updated_at: Mapped[str] = mapped_column(String, nullable=False, default=lambda: datetime.now(UTC).isoformat(), onupdate=lambda: datetime.now(UTC).isoformat())
