"""Chat admission, workspace quiescence, and Manager turn authority.

SessionManager owns the locks and counters. These operations share that state
through its thin APIs so callers, turn cleanup, and workspace retirement keep
using the same admission boundaries.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import asynccontextmanager, nullcontext
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from local_runtime.chatlifecycle.states import ChatLifecycleState
from local_runtime.manager.context import is_manager_chat_id, observation_only
from local_runtime.persistence.chat.history_codec import load_for_ui

if TYPE_CHECKING:
    from local_runtime.chat.sessions import SessionManager


def _is_runtime_turn_source(source: dict[str, Any] | None) -> bool:
    event = ((source or {}).get("ui") or {}).get("runtime_event")
    return isinstance(event, dict) and event.get("audience") == "model"


@dataclass(slots=True)
class _ChatAdmission:
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    handoff_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    active_turns: int = 0
    users: int = 0


class ActiveWorkspaceAgentsError(RuntimeError):
    """Raised when workspace disposal needs explicit interruption consent."""

    def __init__(self, workspace_id: str, active_agent_count: int) -> None:
        super().__init__(
            f"{active_agent_count} active agent(s) are working in workspace {workspace_id}."
        )
        self.workspace_id = workspace_id
        self.active_agent_count = active_agent_count


def workspace_lifecycle_lock(self: SessionManager, workspace_id: str) -> asyncio.Lock:
    """Serialize archival with bounded admission and registration writes."""
    return self._workspace_lifecycle_locks.setdefault(workspace_id, asyncio.Lock())


@asynccontextmanager
async def workspace_retirement(self: SessionManager, user_id: str, workspace_id: str) -> AsyncGenerator[None, None]:
    """Serialize this actor's removals without locking out turn cleanup.

    A second removal must snapshot the first one's committed outcome, not
    its tentative archive. Keep this separate from the admission lock,
    which stopping workers and an explicit restore still need to acquire.
    """
    key = (user_id, workspace_id)
    lock = self._workspace_retirement_locks.setdefault(key, asyncio.Lock())
    self._workspace_retirements[key] = self._workspace_retirements.get(key, 0) + 1
    try:
        async with lock:
            yield
    finally:
        remaining = self._workspace_retirements[key] - 1
        if remaining:
            self._workspace_retirements[key] = remaining
        else:
            del self._workspace_retirements[key]
            del self._workspace_retirement_locks[key]


def workspace_retirement_in_progress(self: SessionManager, user_id: str, workspace_id: str) -> bool:
    return bool(self._workspace_retirements.get((user_id, workspace_id)))


def workspace_pending_chat_ids(self: SessionManager) -> set[str]:
    """Include turns preparing an agent and Socket.IO slots not yet started."""
    return set(self._workspace_turn_reservations) | self.active_prompt_chat_ids()


@asynccontextmanager
async def _reserve_chat_turn(self: SessionManager, chat_id: str) -> AsyncGenerator[tuple[str, str], None]:
    owner_id, workspace_id = await self.store.get_chat_ownership(chat_id)
    async with self.workspace_lifecycle_lock(workspace_id):
        await self._validate_chat_turn_admission(chat_id, owner_id, workspace_id)
        self._workspace_turn_reservations[chat_id] = self._workspace_turn_reservations.get(chat_id, 0) + 1
        self._workspace_turn_scopes.setdefault(chat_id, (owner_id, workspace_id))
    try:
        yield owner_id, workspace_id
    finally:
        remaining = self._workspace_turn_reservations[chat_id] - 1
        if remaining:
            self._workspace_turn_reservations[chat_id] = remaining
        else:
            del self._workspace_turn_reservations[chat_id]
            self._workspace_turn_scopes.pop(chat_id, None)


@asynccontextmanager
async def _resume_manager_scope(
    self: SessionManager, chat_id: str, *, user_message_id: str | None = None,
    read_only: bool | None = None, approval_request_id: str | None = None,
) -> AsyncGenerator[None, None]:
    """Restore admitted authority, including trusted legacy submission metadata."""
    scoped_read_only = False
    if is_manager_chat_id(chat_id):
        _, workspace_id = await self.store.get_chat_ownership(chat_id)
        if approval_request_id is not None:
            pending = await self.message_store.read_pending_approval(
                workspace_id=workspace_id, chat_id=chat_id,
            )
            if pending is not None and pending.request_id == approval_request_id:
                user_message_id = pending.user_message_id
                read_only = pending.manager_observation_only
        source = await self.message_store.read_active_message_line(
            workspace_id=workspace_id, chat_id=chat_id,
            message_id=user_message_id,
        ) if user_message_id else None
        if _is_runtime_turn_source(source):
            event = (source or {}).get("ui", {}).get("runtime_event")
            owner, _ = await self.store.get_chat_ownership(chat_id)
            if not isinstance(event, dict) or not await self.manager_thread.worker_events.trusted(owner, event):
                raise ValueError("Space Assistant requires an admitted user turn or verified worker feedback.")
            if read_only is None:
                read_only = False
        scoped_read_only = read_only
        if scoped_read_only is None:
            records = load_for_ui([source], chat_id=chat_id) if source is not None else []
            # A missing or non-user source cannot restore mutation authority.
            scoped_read_only = True
            if source is not None and records and records[-1].get("role") == "user":
                submission_id = source.get("submission_id") or (source.get("ui") or {}).get("submission_id")
                authority = (records[-1].get("metadata") or {}).get("manager_observation_only")
                scoped_read_only = authority if isinstance(authority, bool) else str(submission_id or "").startswith("sub_manager_check_")
    token = observation_only.set(scoped_read_only)
    try:
        yield
    finally:
        # An abandoned turn generator may be finalized in another task's
        # context, like the stream/emitter bindings. It cannot restore the
        # originating context there, and must not change this task's scope.
        try:
            observation_only.reset(token)
        except ValueError:
            pass


@asynccontextmanager
async def _manager_prompt_scope(
    self: SessionManager, chat_id: str, *, mode: str, parent_message_id: str | None,
    submission_id: str | None,
) -> AsyncGenerator[None, None]:
    """Retry/Continue inherit the durable source turn, not the new request ID."""
    source_id = parent_message_id
    read_only = False
    if is_manager_chat_id(chat_id):
        read_only = str(submission_id or "").startswith("sub_manager_check_")
        if mode in {"continue", "regenerate"}:
            read_only = None
            if mode == "continue":
                _, workspace_id = await self.store.get_chat_ownership(chat_id)
                lines = await self.message_store.read_active_segment_lines(workspace_id=workspace_id, chat_id=chat_id)
                records = load_for_ui(lines, chat_id=chat_id)
                source_id = next((row["message_id"] for row in reversed(records) if row["role"] == "user"), None)
    async with self._resume_manager_scope(chat_id, user_message_id=source_id, read_only=read_only):
        yield


async def run_chat_metadata_operation(
    self: SessionManager,
    chat_id: str,
    operation: Callable[[], Awaitable[Any]],
) -> Any:
    """Serialize next-turn settings with idle-only chat operations."""
    admission = self._retain_chat_admission(chat_id)
    try:
        async with admission.lock:
            return await operation()
    finally:
        self._release_chat_admission(chat_id, admission)


async def try_run_chat_idle_operation[T](
    self: SessionManager,
    chat_id: str,
    operation: Callable[[], Awaitable[T]],
) -> tuple[bool, T | None]:
    admission = self._retain_chat_admission(chat_id)
    try:
        async with admission.lock:
            if admission.active_turns:
                return False, None
            return True, await operation()
    finally:
        self._release_chat_admission(chat_id, admission)


@asynccontextmanager
async def serialize_chat_handoff(self: SessionManager, chat_id: str) -> AsyncGenerator[None]:
    """Serialize exports without reserving the chat's next turn."""
    admission = self._retain_chat_admission(chat_id)
    try:
        async with admission.handoff_lock:
            yield
    finally:
        self._release_chat_admission(chat_id, admission)


@asynccontextmanager
async def _admit_chat_turn(self: SessionManager, chat_id: str) -> AsyncGenerator[None]:
    admission = self._retain_chat_admission(chat_id)
    entered = False
    try:
        async with admission.lock:
            admission.active_turns += 1
            entered = True
        yield
    finally:
        if entered:
            async with admission.lock:
                admission.active_turns -= 1
        self._release_chat_admission(chat_id, admission)


def _retain_chat_admission(self: SessionManager, chat_id: str) -> _ChatAdmission:
    admission = self._chat_admissions.setdefault(chat_id, _ChatAdmission())
    admission.users += 1
    return admission


def _release_chat_admission(self: SessionManager, chat_id: str, admission: _ChatAdmission) -> None:
    admission.users -= 1
    if admission.users == 0 and self._chat_admissions.get(chat_id) is admission:
        self._chat_admissions.pop(chat_id, None)


async def pause_active_turns(self: SessionManager) -> int:
    """Stop in-flight turns (auth/network sagas call this on connectivity
    or session loss). Returns the count signalled.

    Turns parked at ``WAITING_FOR_APPROVAL`` are deliberately left waiting:
    a parked approval has nothing in flight to the gateway, and it is the
    state most likely to be alive across a transient offline blip (laptop
    sleep, network hop). Cancelling it would silently discard the user's
    pending decision. When the approval is eventually answered, the resume
    either succeeds (connectivity returned) or surfaces a clear, retryable
    error through the normal stream-error path.

    The stopped turns are saved as ``interrupted``: the user didn't stop
    them."""
    count = 0
    for chat_id in self.chat_agents.active_chat_ids():
        agent = self.chat_agents.get(chat_id)
        if agent is None or agent.state == ChatLifecycleState.WAITING_FOR_APPROVAL:
            continue
        if await self.request_stop(chat_id, by_user=False):
            count += 1
    return count


async def drain_active_turns(
    self: SessionManager,
    *,
    timeout: float = 5.0,
    preserve_chat_ids: set[str] | None = None,
) -> int:
    """Graceful shutdown: hold new turns, stop every in-flight turn, and
    wait (bounded by ``timeout``) for their stopped-state persistence to
    land before the caller tears the runtime down.

    Without this, shutdown hard-cancels turns mid-flight (``close_all``),
    dropping partial work; here each turn unwinds through the normal
    ``request_stop`` path and persists a valid ``interrupted`` turn (with
    any dangling tool call sealed). Returns the count stopped.

    ``preserve_chat_ids`` names turns parked at a durable interaction
    boundary. They are hard-cancelled later by ``close_all`` without
    writing a stopped assistant turn, leaving their SQLite checkpoint
    available for restart-resume.
    """
    self.hold_new_turns(reason="shutdown")
    preserved = preserve_chat_ids or set()
    tasks: list[asyncio.Task[Any]] = []
    count = 0
    for chat_id in self.chat_agents.active_chat_ids():
        agent = self.chat_agents.get(chat_id)
        if agent is None:
            continue
        if chat_id in preserved:
            continue
        task = agent.current_turn_task
        if await self.request_stop(chat_id, by_user=False):
            count += 1
        if task is not None and not task.done():
            tasks.append(task)
    if tasks:
        # asyncio.wait never raises on task exceptions/cancellation — it just
        # returns once they settle (or the timeout elapses).
        await asyncio.wait(tasks, timeout=timeout)
    return count


def _workspace_agents(self: SessionManager, workspace_id: str) -> list[Any]:
    return [
        agent
        for chat_id in self.chat_agents.active_chat_ids()
        if (agent := self.chat_agents.get(chat_id)) is not None
        and agent.workspace_id == workspace_id
    ]


def active_agents(self: SessionManager, workspace_id: str) -> list[tuple[Any, asyncio.Task[Any]]]:
    """The workspace's agents with a turn running, and that turn."""
    return [
        (agent, task)
        for agent in self._workspace_agents(workspace_id)
        if (task := agent.current_turn_task) is not None and not task.done()
    ]


async def require_idle_workspace(self: SessionManager, workspace_id: str, *, user_id: str) -> None:
    """Refuse non-forced removal before publishing its tentative archive.

    The caller holds the lifecycle lock so no new turn can be admitted
    between this check and that write. An admitted hook must not observe
    a tentative archive and abort before quiescence asks for confirmation.
    """
    candidates = self.workspace_pending_chat_ids() | {
        agent.chat_id for agent, _task in self.active_agents(workspace_id)
    }
    active = set()
    for chat_id in candidates:
        try:
            owner, workspace = self._workspace_turn_scopes.get(chat_id) or await self.store.get_chat_ownership(chat_id)
        except KeyError:
            continue  # An unadmitted, deleted chat cannot start a turn.
        if owner == user_id and workspace == workspace_id:
            active.add(chat_id)
    if active:
        raise ActiveWorkspaceAgentsError(workspace_id, len(active))


async def quiesce_workspace(
    self: SessionManager,
    workspace_id: str,
    *,
    force: bool = False,
    timeout: float = 5.0,
    user_id: str | None = None,
    lifecycle_lock_held: bool = False,
) -> int:
    """Stop live workspace resources without deleting durable state.

    Active turns must unwind through ``request_stop`` before their agent's
    workspace and MCP pool are closed.  A bare ``ChatAgent.close`` only
    schedules task cancellation, so disposing immediately afterward can
    race the stopped-turn persistence path.

    With ``user_id``, only that actor's chats are stopped; the shared
    workspace stays open while another user's agents still use it.
    """
    deadline = asyncio.get_running_loop().time() + timeout
    # An agent learns its workspace when its build finishes; a turn admitted
    # here that is still building is known only by its admission scope.
    agents = [
        agent
        for chat_id in self.chat_agents.active_chat_ids()
        if (agent := self.chat_agents.get(chat_id)) is not None
        and workspace_id in (agent.workspace_id, (self._workspace_turn_scopes.get(chat_id) or (None, None))[1])
    ]
    if user_id is not None:
        owned = []
        for agent in agents:
            try:
                owner_id, _ = await self.store.get_chat_ownership(agent.chat_id)
            except KeyError:
                owner_id = user_id  # A deleted chat's agent has no other owner.
            if owner_id == user_id:
                owned.append(agent)
        agents = owned
    active_agents = [
        (agent, task)
        for agent in agents
        if (task := agent.current_turn_task) is not None and not task.done()
    ]
    active_chat_ids = {agent.chat_id for agent, _task in active_agents}
    active_chat_ids.update(
        chat_id for chat_id, (owner, reserved_workspace) in self._workspace_turn_scopes.items()
        if reserved_workspace == workspace_id and (user_id is None or owner == user_id)
    )
    if active_chat_ids and not force:
        # This branch intentionally contains no await or mutation. The
        # caller must explicitly retry with force before a running turn is
        # interrupted.
        raise ActiveWorkspaceAgentsError(workspace_id, len(active_chat_ids))

    active_turns: list[asyncio.Task[Any]] = []
    for agent, task in active_agents:
        await agent.request_stop()
        active_turns.append(task)
    if active_turns:
        # As in runtime shutdown, bound the drain so an uncooperative MCP
        # call cannot hang this request forever. Removing a workspace from
        # the desktop or rolling back a worktree while a turn remains live
        # is unsafe, so abort disposal until the turn has drained.
        _, pending = await asyncio.wait(active_turns, timeout=max(0.0, deadline - asyncio.get_running_loop().time()))
        if pending:
            raise TimeoutError(
                f"Timed out waiting for {len(pending)} active turn(s) "
                f"in workspace {workspace_id} to stop."
            )

    chat_ids = [agent.chat_id for agent in agents]
    for chat_id in chat_ids:
        await self.chat_agents.close(chat_id)
    # The earlier ownership snapshot can predate another actor's admission
    # while the stopped turn drains. Inspect again while admission is locked.
    # Idle archival already owns this lock; stopping a turn must not hold it
    # because that turn needs it to release its admission reservation.
    while True:
        expired = asyncio.get_running_loop().time() >= deadline
        async with (nullcontext() if lifecycle_lock_held else self.workspace_lifecycle_lock(workspace_id)):
            owners = await self._workspace_live_owners(workspace_id) if user_id is not None else set()
            if not owners:
                await self.workspace_registry.dispose(workspace_id)
                break
            if owners - {user_id}:
                break  # This actor is quiesced; a different actor still owns the pool.
            if expired and force and not await self._workspace_live_owners(workspace_id, ignoring=set(chat_ids)):
                # Only turns whose agents this call closed remain, e.g. one
                # admitted just before removal that is still connecting MCP
                # servers. A closed agent cannot start its turn, so a forced
                # removal closes the pool instead of failing on it.
                await self.workspace_registry.dispose(workspace_id)
                break
        # A stopped agent can finish before its Socket.IO slot unwinds.
        # Wait outside admission's lock, then close the pool before success.
        remaining = deadline - asyncio.get_running_loop().time()
        if expired:
            raise TimeoutError(f"Timed out waiting for admitted turns in workspace {workspace_id} to drain.")
        await asyncio.sleep(max(0.0, min(0.05, remaining)))
    return len(chat_ids)


async def _workspace_live_owners(
    self: SessionManager, workspace_id: str, *, ignoring: set[str] | frozenset[str] = frozenset(),
) -> set[str | None]:
    """Owners of live agents or admitted turns; ``ignoring`` skips chats
    whose agents were closed, unless a new agent has since been built."""
    owners: set[str | None] = set()
    for chat_id in set(self.chat_agents.active_chat_ids()) | self.workspace_pending_chat_ids():
        agent = self.chat_agents.get(chat_id)
        if chat_id in ignoring and agent is None:
            continue
        try:
            owner_id, reserved_workspace_id = self._workspace_turn_scopes.get(chat_id) or await self.store.get_chat_ownership(chat_id)
        except KeyError:
            if agent is not None and agent.workspace_id == workspace_id:
                owners.add(None)  # Preserve a live agent whose owner is no longer known.
            # A slot with neither an agent nor an admitted scope owns no
            # workspace resources; missing chat rows cannot pass admission.
            continue
        if reserved_workspace_id == workspace_id or (agent is not None and agent.workspace_id == workspace_id):
            owners.add(owner_id)
    return owners
