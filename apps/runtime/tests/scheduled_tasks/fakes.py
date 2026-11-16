"""Stand-ins for the collaborators the scheduler drives, plus a task factory.

A plain module rather than conftest.py: these are classes and a helper the
test modules call by name, and an import is the honest way to get them.
Only the fixture that wires them together lives in conftest.py, because a
fixture has to be injected rather than imported.
"""

from __future__ import annotations

import uuid
from collections.abc import Awaitable, Callable
from types import SimpleNamespace
from typing import Any

from local_runtime.persistence.sql.workspace_store import WorkspaceStore

DEFAULT_PREFS = {"llm_id": "llm_test", "mode": "default"}


class FakeChatRepository:
    def __init__(self) -> None:
        #: Set by FakeSessionManager, so a write can see whether the chat's
        #: metadata lock was held when it was made.
        self.manager: Any = None
        self.created: list[dict[str, Any]] = []
        self.forked: list[str] = []
        self.updated: list[dict[str, Any]] = []
        self.archived: list[str] = []
        self.archive_failures: set[str] = set()
        #: Chats whose ``get_chat`` raises, the way a store error does. Not
        #: reachable through a whole run: a run probes the chat before it
        #: applies pins and gives up on any failure there, so only a direct
        #: call reaches the write that reads the chat a second time.
        self.get_chat_failures: set[str] = set()
        #: Chats that no longer exist, as deleting one from the desktop leaves
        #: them. A run that names one must recover rather than fail.
        self.missing: set[str] = set()
        #: The workspace a chat not created here is taken to belong to — the
        #: task's own, so "same chat" finds its previous run's chat by default.
        self.home_workspace_id: str | None = None
        # One prior chat with a model picked, so scheduled runs can inherit it.
        self.existing_chats: list[Any] = [
            SimpleNamespace(
                chat_id="chat_prior",
                metadata={"composer_preferences": dict(DEFAULT_PREFS)},
            )
        ]

    async def list_chats(self, *, workspace_id: str, limit: int = 20, **_: Any):
        """This workspace's chats, newest first -- and only this workspace's.

        The real query is scoped to one workspace. A fake that answered for
        every workspace alike hid the one thing worth testing here: a run in a
        brand-new worktree checkout would inherit a model from the project
        folder's chats, so the empty-checkout case never appeared.

        ``existing_chats`` stands for transcripts a person left before any run.
        They belong to ``home_workspace_id`` unless an entry names its own, so
        a test needing a model in a second workspace says so with
        :meth:`seed_workspace_model`.
        """
        made_here = [
            SimpleNamespace(
                chat_id=chat["chat_id"],
                metadata={
                    "composer_preferences": dict(chat["composer_preferences"] or {})
                },
            )
            for chat in reversed(self.created)
            if chat["workspace_id"] == workspace_id
        ]
        seeded = [
            chat
            for chat in self.existing_chats
            if getattr(chat, "workspace_id", self.home_workspace_id) == workspace_id
        ]
        return (made_here + seeded)[:limit]

    def seed_workspace_model(
        self, workspace_id: str, prefs: dict[str, Any] | None = None
    ) -> None:
        """Give ``workspace_id`` a prior chat with a model picked in it."""
        self.existing_chats.append(
            SimpleNamespace(
                chat_id=f"chat_prior_{workspace_id}",
                workspace_id=workspace_id,
                metadata={"composer_preferences": dict(prefs or DEFAULT_PREFS)},
            )
        )

    async def get_chat(self, chat_id: str, **_: Any):
        if chat_id in self.missing:
            raise KeyError(chat_id)
        if chat_id in self.get_chat_failures:
            raise RuntimeError(f"cannot read {chat_id}")
        return SimpleNamespace(
            chat_id=chat_id,
            metadata={"composer_preferences": dict(self.preferences_of(chat_id))},
        )

    def preferences_of(self, chat_id: str) -> dict[str, Any]:
        """The composer preferences this chat carries now.

        Per chat rather than one answer for every chat: a pin is merged onto
        them and the whole set is then replaced, so a fake that always said
        DEFAULT_PREFS could not show a pin clearing the model beside it.
        """
        for chat in self.created:
            if chat["chat_id"] == chat_id:
                return dict(chat["composer_preferences"] or {})
        return dict(DEFAULT_PREFS)

    async def get_chat_workspace_id(self, chat_id: str) -> str | None:
        """Which workspace the chat belongs to, as the real repository answers.

        Chats this fake created record the workspace they were made in; one
        written here by name is assumed to belong to the first workspace that
        made a chat, which is what a pre-existing transcript looks like.
        """
        if chat_id in self.missing:
            return None
        for chat in self.created:
            if chat["chat_id"] == chat_id:
                return chat["workspace_id"]
        return self.home_workspace_id

    async def archive_chat(self, chat_id: str, **_: Any) -> None:
        if chat_id in self.archive_failures:
            raise RuntimeError(f"cannot archive {chat_id}")
        self.archived.append(chat_id)

    async def update_chat(self, chat_id: str, **fields: Any):
        # ``serialized`` records whether the caller held the chat's metadata
        # lock, so a test can assert the write happened inside it rather than
        # merely that the lock was taken somewhere.
        self.updated.append({
            "chat_id": chat_id,
            "serialized": getattr(self.manager, "in_metadata_operation", False),
            **fields,
        })
        if "composer_preferences" in fields:
            # Replaced whole, not merged field by field -- what the store does
            # (one metadata key holds the set), and the reason a caller has to
            # merge before it writes.
            for chat in self.created:
                if chat["chat_id"] == chat_id:
                    chat["composer_preferences"] = dict(fields["composer_preferences"] or {})
        return SimpleNamespace(chat_id=chat_id, **fields)

    async def last_message_id(self, chat_id: str, **_: Any) -> str | None:
        """The id a fork of ``chat_id`` would end at."""
        if chat_id in self.missing:
            raise KeyError(chat_id)
        return f"msg_{chat_id}_last"

    async def _new_chat(
        self,
        *,
        workspace_id: str,
        title: str | None,
        composer_preferences: dict[str, Any] | None,
    ):
        chat_id = f"chat_{uuid.uuid4().hex[:8]}"
        self.created.append({
            "workspace_id": workspace_id,
            "title": title,
            "chat_id": chat_id,
            "composer_preferences": composer_preferences,
        })
        return SimpleNamespace(chat_id=chat_id)

    async def create_chat(
        self,
        *,
        workspace_id: str,
        title: str | None = None,
        composer_preferences: dict[str, Any] | None = None,
        **_: Any,
    ):
        return await self._new_chat(
            workspace_id=workspace_id,
            title=title,
            composer_preferences=composer_preferences,
        )

    async def fork_chat(
        self,
        chat_id: str,
        fork_at_message_id: str,
        **_: Any,
    ):
        if chat_id in self.missing:
            raise KeyError(chat_id)
        if await self.last_message_id(chat_id) != fork_at_message_id:
            raise KeyError(fork_at_message_id)
        self.forked.append(chat_id)
        # A fork lands in the workspace its parent is in, as the real one does.
        # A fake value here read as "another workspace" to the run's own guard,
        # so a branch-mode task stopped branching after its second run.
        return await self._new_chat(
            workspace_id=await self.get_chat_workspace_id(chat_id),
            title="fork",
            # A fork copies the parent's metadata, preferences included.
            composer_preferences=self.preferences_of(chat_id),
        )


class FakeSessionManager:
    """Just enough of SessionManager for the scheduler: workspace_store,
    chat_repository, run_prompt, holding_new_turns."""

    def __init__(self, workspace_store: WorkspaceStore) -> None:
        self.workspace_store = workspace_store
        self.chat_repository = FakeChatRepository()
        self.chat_repository.manager = self
        self.holding_new_turns = False
        #: Chats whose metadata lock was taken, in order.
        self.metadata_operations: list[str] = []
        self.in_metadata_operation = False
        self.prompt_events: list[dict[str, Any]] = [{"type": "done"}]
        self.prompt_error: Exception | None = None
        self.prompts_run: list[tuple[str, str | None]] = []
        self.closed: list[str] = []

    async def close_chat(self, chat_id: str) -> None:
        self.closed.append(chat_id)

    async def run_chat_metadata_operation(
        self, chat_id: str, operation: Callable[[], Awaitable[Any]]
    ) -> Any:
        """Serialize a next-turn settings write, as SessionManager does.

        The real one holds the chat's admission lock. Nothing here runs
        concurrently, so the lock itself has nothing to do; what matters is
        that the scheduler takes the same path it takes in production, and
        that a test can see it did.
        """
        self.metadata_operations.append(chat_id)
        self.in_metadata_operation = True
        try:
            return await operation()
        finally:
            self.in_metadata_operation = False

    async def run_prompt(self, chat_id: str, *, prompt: str | None, **kwargs: Any):
        self.prompts_run.append((chat_id, prompt))
        self.last_prompt_kwargs = kwargs
        # The persistence layer enforces this invariant; mirror it here so a
        # regression fails loudly in tests.
        if bool(kwargs.get("submission_id")) != bool(kwargs.get("submission_payload_hash")):
            raise ValueError("Submission ID and payload hash must be provided together.")
        # A real turn reads its model from the chat's composer preferences and
        # refuses to build an agent without one. Mirrored for the same reason:
        # a scheduler that cleared a chat's model otherwise looked like a run
        # that worked.
        if not self.chat_repository.preferences_of(chat_id).get("llm_id"):
            raise RuntimeError(
                "No LLM selected. Pick a model in the composer before sending a prompt."
            )
        if self.prompt_error is not None:
            raise self.prompt_error
        for event in self.prompt_events:
            yield event


class FakePublisher:
    """Records facts. Mirrors SchedulerPublisher: the task row is positional,
    everything else keyword."""

    def __init__(self) -> None:
        self.published: list[dict[str, Any]] = []
        self.input_required: list[dict[str, Any]] = []
        self.started: list[dict[str, Any]] = []
        self.cancelled: list[dict[str, Any]] = []

    def run_completed(self, task: Any, **kwargs: Any) -> None:
        self.published.append({"task": task, **kwargs})

    def run_input_required(self, task: Any, **kwargs: Any) -> None:
        self.input_required.append({"task": task, **kwargs})

    def run_started(self, task: Any, **kwargs: Any) -> None:
        self.started.append({"task": task, **kwargs})

    def task_cancelled(self, task: Any, **kwargs: Any) -> None:
        self.cancelled.append({"task": task, **kwargs})


async def _make_task(env, **overrides) -> Any:
    fields: dict[str, Any] = {
        "workspace_id": env.workspace.id,
        "title": "MR summary",
        "prompt": "Summarize my MRs",
        "schedule_type": "interval",
        "interval_seconds": 3600,
        "delivery": "notify",
        "status": "active",
    }
    fields.update(overrides)
    return await env.store.create(**fields)
