"""FastAPI app factory for the runtime daemon with Socket.IO."""

from __future__ import annotations

import asyncio
import json
import os
from collections.abc import AsyncGenerator, Callable
from contextlib import AsyncExitStack, asynccontextmanager
from importlib import import_module
from pathlib import Path
from typing import TYPE_CHECKING, Any

import pydantic_ai
import structlog
from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse
from filelock import FileLock, Timeout
from zod_sdk.app import CORSConfig, ObservabilityConfig, ZodService
from zod_sdk.app.cors import install_cors
from zod_sdk.client.session import (
    InMemoryStreamSessionStore,
    PendingInteractionKind,
)

from local_runtime.acp.agents_router import router as acp_agents_router
from local_runtime.acp.http_router import router as execution_harnesses_router
from local_runtime.acp.tool_bridge import TOOL_BRIDGE_PATH, AcpToolBridge
from local_runtime.api.routes.mr_hub import router as mr_hub_router
from local_runtime.auth.events_router import auth_events
from local_runtime.auth.http_router import browser_router as browser_auth_router
from local_runtime.auth.http_router import router as auth_router
from local_runtime.auth.state_publisher import AuthPublisher
from local_runtime.auth.tracker import AuthTracker
from local_runtime.bots.http_router import router as bots_router
from local_runtime.chat.http_router import all_chats_router
from local_runtime.chat.http_router import router as chats_router
from local_runtime.chat.preferences_events import chat_preferences_events
from local_runtime.chat.recovery_settings_router import router as recovery_settings_router
from local_runtime.chat.sessions import SessionManager
from local_runtime.chat.title_events_router import chat_title_events
from local_runtime.chatlifecycle.events_router import chatlifecycle_events
from local_runtime.client_compat import (
    CLIENT_NAME_HEADER,
    CLIENT_VARIANT_HEADER,
    CLIENT_VERSION_HEADER,
    check_client_compatibility,
)
from local_runtime.customization.router import router as customization_router
from local_runtime.deps import require_auth_token
from local_runtime.errors import install_error_handlers
from local_runtime.event_bus.app import RuntimeEventApp
from local_runtime.event_bus.dedup import SagaDedup
from local_runtime.event_bus.providers import (
    get_runtime_settings,
    get_saga_dedup,
    get_session_manager,
    get_socket_emitter,
)
from local_runtime.filesystem.http_router import router as filesystem_router
from local_runtime.gateway.health import (
    gateway_reachable,
    start_gateway_health_check,
    stop_gateway_health_check,
)
from local_runtime.gateway.models_router import router as models_router
from local_runtime.gateway.settings_router import router as gateway_settings_router
from local_runtime.git.http_router import catalog_router as git_catalog_router
from local_runtime.git.http_router import router as git_router
from local_runtime.handoff.http_router import router as handoff_router
from local_runtime.harness.capabilities.artifact.router import router as artifacts_router
from local_runtime.harness.capabilities.memory.router import router as memory_router
from local_runtime.harness.capabilities.plan.router import router as plans_router
from local_runtime.harness.capabilities.todo.router import router as todo_router
from local_runtime.llm.http_router import router as llm_router
from local_runtime.manager.context import is_manager_chat_id
from local_runtime.manager.events import (
    COMBINED_WAKEUP_CHARS,
    combine_wakeups,
    retire_removed_watch,
)
from local_runtime.manager.http_router import router as manager_thread_router
from local_runtime.manager.index import INDEX_PENDING_HEADER
from local_runtime.marketplace.http_router import router as marketplace_router
from local_runtime.mcp.apps_http_router import router as mcp_apps_router
from local_runtime.mcp.desktop_http_router import router as desktop_mcp_router
from local_runtime.mcp.events_router import mcp_events
from local_runtime.mcp.global_pool import GlobalMcpService
from local_runtime.mcp.http_router import router as mcp_router
from local_runtime.mcp.publisher import McpPublisher
from local_runtime.mcp.tracker import McpConnectionTracker
from local_runtime.network.events_router import network_events
from local_runtime.network.http import make_http_client, shutdown_runtime_transport
from local_runtime.network.probe import NetworkProbe
from local_runtime.network.publisher import NetworkPublisher
from local_runtime.persistence.chat.recovery_router import router as chat_recovery_router
from local_runtime.persistence.sql.data_meta import RuntimeTooOldForDataError
from local_runtime.persistence.sql.engine import MigrationFailedTerminalError, init_db, open_db
from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
from local_runtime.persistence.sql.scheduler_store import SchedulerTaskStore
from local_runtime.persistence.sql.stream_session_store import (
    CachedStreamSessionStore,
    SqliteStreamSessionStore,
)
from local_runtime.profile.http_router import router as profile_router
from local_runtime.prompts.http_router import router as prompts_router
from local_runtime.runtime.http_router import activity_router
from local_runtime.runtime.http_router import router as health_router
from local_runtime.runtime.ownership import StorageOwnedError, StorageOwner, assert_no_legacy_writer
from local_runtime.runtime.socket_server import (
    RuntimeSocketIOServer,
    SchedulerChatStream,
    SioSocketEmitter,
)
from local_runtime.scheduled_tasks import agent_tools as scheduler_agent_tools
from local_runtime.scheduled_tasks.events_router import scheduler_events
from local_runtime.scheduled_tasks.http_router import router as scheduler_router
from local_runtime.scheduled_tasks.publisher import SchedulerPublisher
from local_runtime.scheduled_tasks.service import SchedulerService
from local_runtime.scheduler import scheduler as app_scheduler
from local_runtime.scheduler.events_router import scheduler_routers
from local_runtime.scheduler.metrics import SchedulerMetricsPublisher
from local_runtime.scheduler.startup import SchedulerStartup
from local_runtime.scratchpad.http_router import router as scratchpad_router
from local_runtime.settings import RuntimeSettings, data_dir, get_settings
from local_runtime.skills.http_router import router as skills_router
from local_runtime.skills.reviewed_install import recover_skill_installs
from local_runtime.storage_usage.http_router import router as storage_router
from local_runtime.version import get_runtime_version
from local_runtime.workspace.events_router import workspace_events
from local_runtime.workspace.http_router import router as workspaces_router
from local_runtime.workspace.merge import fold_duplicate_workspaces
from local_runtime.workspace.publisher import WorkspacePublisher
from local_runtime.workspace_templates.http_router import router as workspace_templates_router

if TYPE_CHECKING:
    from collections.abc import Awaitable

    from starlette.responses import Response
    from starlette.types import ASGIApp


# Importing these modules declares their scheduled jobs.
for _jobs_module in (
    "local_runtime.persistence.sql.backup_retention",
    "local_runtime.runtime.housekeeping",
    "local_runtime.runtime.version_retention",
    "local_runtime.scratchpad.retention",
):
    import_module(_jobs_module)

logger = structlog.get_logger(__name__)

# pydantic-ai v2 prints a welcome banner on the first agent run when stderr is
# a terminal or a coding agent is detected: noise in a daemon's log and in the
# terminal of anyone running the runtime by hand.
# pydantic-ai's documented switch, which it declares as the literal True.
vars(pydantic_ai)["BANNER_ENABLED"] = False




sio_server = RuntimeSocketIOServer()


def create_runtime_app(
    settings: RuntimeSettings,
    *,
    auth_token: str | None = None,
    runtime_port: int | None = None,
    before_migration: Callable[[], None] | None = None,
) -> Any:
    """Create the runtime daemon ASGI application."""
    from local_runtime.logging import configure_runtime_logging
    from local_runtime.runtime.log_files import set_feature_log_folder

    # Also cover reload workers and clients embedding the app without the CLI.
    configure_runtime_logging()
    set_feature_log_folder(settings.runtime_log_path.parent)
    db_conn = None
    manager = None
    runtime_events: RuntimeEventApp | None = None
    workspace_publisher: WorkspacePublisher | None = None
    mcp_connection_tracker: McpConnectionTracker | None = None
    acp_tools = AcpToolBridge(runtime_port=runtime_port)

    async def _emit_mcp_connection(
        workspace_id: str, server_alias: str, signal: str, error: str
    ) -> None:
        # Drive the per-server McpConnection state machine; it publishes mcp.*
        # facts that the mcp saga consumes (decoupled producer → SM → bus → saga).
        if mcp_connection_tracker is None:
            return
        try:
            await mcp_connection_tracker.on_signal(workspace_id, server_alias, signal, error=error)
        except Exception as exc:  # pragma: no cover - defensive
            logger.warning(
                "Failed to drive mcp connection state machine",
                workspace=workspace_id,
                alias=server_alias,
                signal=signal,
                error=str(exc),
            )

    async def _emit_mcp_error(workspace_id: str, server_alias: str, error: str) -> None:
        # Publish a fact; the workspace router's Socket.IO subscriber emits to
        # clients (decoupled producer → bus → subscriber).
        if workspace_publisher is None:
            return
        try:
            workspace_publisher.mcp_server_error(
                workspace_id=workspace_id, server_alias=server_alias, error=error
            )
        except Exception as exc:  # pragma: no cover - defensive
            logger.warning(
                "Failed to publish workspace.mcp_server_error",
                workspace=workspace_id,
                alias=server_alias,
                error=str(exc),
            )

    async def _emit_watch_change(workspace_id: str) -> None:
        if workspace_publisher is None:
            return
        try:
            workspace_publisher.config_changed(workspace_id=workspace_id)
        except Exception as exc:  # pragma: no cover - defensive
            logger.warning(
                "Failed to publish workspace.config_changed",
                workspace_id=workspace_id,
                error=str(exc),
            )

    @asynccontextmanager
    async def initialized_lifespan(
        _app: FastAPI, resources: AsyncExitStack,
    ) -> AsyncGenerator[None, None]:
        nonlocal db_conn, manager, runtime_events, workspace_publisher
        nonlocal mcp_connection_tracker
        from local_runtime.runtime.startup import publish_startup_phase

        publish_startup_phase(settings, "initializing")
        _app.state.startup_error = None
        sio_server.stream_store = InMemoryStreamSessionStore()
        sio_server._closing = False
        sio_server.expected_auth_token = auth_token
        await asyncio.to_thread(assert_no_legacy_writer, settings)

        # One runtime per DATA DIRECTORY, regardless of version. The instance
        # lock (runtime.lock) is version-scoped, so a leftover runtime from an
        # older version can still be alive holding zod.db — which makes the
        # startup migration fail with an opaque PermissionError (WinError 5)
        # on Windows. Fail fast with an actionable error naming the holder.
        data_lock = FileLock(str(settings.resolved_data_dir / "runtime-data.lock"))
        owner_path = settings.resolved_data_dir / "runtime-data.owner.json"

        def _release_data_lock() -> None:
            try:
                data_lock.release()
            except Exception:  # pragma: no cover - defensive
                pass
            try:
                owner_path.unlink(missing_ok=True)
            except OSError:
                pass

        try:
            # Grace period covers the normal upgrade race where the previous
            # runtime is still finishing its graceful shutdown.
            data_lock.acquire(timeout=10)
        except Timeout:
            owner: dict[str, Any] = {}
            try:
                owner = json.loads(owner_path.read_text(encoding="utf-8"))
            except Exception:
                pass
            logger.error(
                "Another runtime already serves this data directory",
                data_dir=str(settings.resolved_data_dir),
                owner=owner,
            )
            _app.state.startup_error = {
                "code": "data_dir_locked",
                "message": (
                    "Another Zod runtime process is already serving this data "
                    "directory — it may be a leftover from an older version. "
                    "Close it (or end the process) and restart."
                ),
                "details": {"data_dir": str(settings.resolved_data_dir), "owner": owner},
            }
            yield
            return
        try:
            owner_path.write_text(
                json.dumps({"pid": os.getpid(), "runtime_version": get_runtime_version()}),
                encoding="utf-8",
            )
        except OSError:  # pragma: no cover - diagnostics only
            pass

        # Initialize SQLAlchemy engine + session factory. Migration failures keep
        # the process serving health/ready so clients can show a structured error
        # instead of watching the OS service crash-loop.
        try:
            publish_startup_phase(settings, "migrating")
            db_engine, session_factory = await init_db(
                settings.db_path,
                dev_mode=settings.dev_mode,
                before_migration=before_migration,
            )
        except RuntimeTooOldForDataError as exc:
            logger.error("Runtime too old for data directory", error=str(exc), exc_info=True)
            _app.state.startup_error = exc.envelope()
            yield
            _release_data_lock()
            return
        except MigrationFailedTerminalError as exc:
            # Auto-loop bailed out — the underlying error isn't transient and
            # the runtime can't proceed. The preservation-first migration
            # path leaves the source DB untouched and Desktop offers only
            # non-destructive recovery actions for this code.
            logger.error(
                "Runtime startup migration failed terminally",
                attempts=exc.attempts,
                elapsed_seconds=exc.elapsed_seconds,
                last_error=str(exc.last_error),
            )
            backup_path = getattr(exc.last_error, "backup_path", None)
            _app.state.startup_error = {
                "code": "migration_failed_terminal",
                "message": (
                    "Runtime data migration failed. The original database was preserved. "
                    "Repair the runtime or copy diagnostics before retrying."
                ),
                "details": {
                    "attempts": exc.attempts,
                    "elapsed_seconds": exc.elapsed_seconds,
                    "last_error": str(exc.last_error),
                    "backup_path": str(backup_path) if backup_path else None,
                },
            }
            yield
            _release_data_lock()
            return
        except Exception as exc:
            logger.error("Runtime startup migration failed", error=str(exc), exc_info=True)
            _app.state.startup_error = {
                "code": "migration_failed",
                "message": "Runtime data migration failed. Repair or export data before continuing.",
                "details": {"error": str(exc)},
            }
            yield
            _release_data_lock()
            return
        # Raw aiosqlite connection for stores that haven't moved to
        # SQLAlchemy yet. Schema is already in place (init_db above ran
        # alembic upgrade head or create_all depending on dev_mode).
        publish_startup_phase(settings, "opening_storage")
        resources.push_async_callback(db_engine.dispose)
        db_conn = await open_db(settings.db_path)
        resources.push_async_callback(db_conn.close)
        durable_stream_store = await SqliteStreamSessionStore.open(
            settings.resolved_data_dir / "stream-sessions.db"
        )
        sio_server.stream_store = CachedStreamSessionStore(durable_stream_store)
        resources.push_async_callback(sio_server.stream_store.close)
        await sio_server.stream_store.prune_expired()

        async def _emit_stream_event(chat_id: str, event_type: str, data: dict[str, Any]) -> None:
            await sio_server.emit_to_chat(chat_id, event_type, data)

        runtime_events = RuntimeEventApp()
        # Process-wide pool for global mcp.json servers (and per-user default
        # connections): same config path the mcp HTTP router writes, same
        # three fan-out callbacks the workspaces use — with the reserved
        # "global" scope the sagas expand to every active workspace.
        global_mcp = GlobalMcpService(
            config_path=settings.resolved_data_dir / "mcp.json",
            mcp_error_callback=_emit_mcp_error,
            mcp_connection_callback=_emit_mcp_connection,
            config_changed_callback=_emit_watch_change,
        )
        resources.push_async_callback(global_mcp.close)
        _app.state.global_mcp = global_mcp
        manager = SessionManager(
            settings,
            db_conn,
            runtime_events=runtime_events,
            session_factory=session_factory,
            mcp_error_callback=_emit_mcp_error,
            emit_stream_event=_emit_stream_event,
            watch_callback=_emit_watch_change,
            mcp_connection_callback=_emit_mcp_connection,
            global_mcp=global_mcp,
            task_wakeup=sio_server.submit_task_wakeup,
            start_runtime_turn=sio_server.start_runtime_turn,
        )
        resources.push_async_callback(manager.close_all)
        await resources.enter_async_context(acp_tools.running())
        manager.harnesses.tool_bridge = acp_tools
        await manager.bots.initialize()
        publish_startup_phase(settings, "recovering_scratchpad")
        steering_queue, message_store = manager.steering_queue, manager.message_store

        async def has_scratchpad_input(workspace_id: str, chat_id: str, message_id: str) -> bool:
            # Steered attachments are accepted durably in their own queue
            # before the running turn can append its complete model history.
            return await steering_queue.has_prepared_input(workspace_id, chat_id, message_id) or await message_store.has_message_id(workspace_id, chat_id, message_id)

        finalized_claims, rolled_back_claims = await manager.scratchpad.recover_pending_claims(
            has_scratchpad_input,
        )
        if finalized_claims or rolled_back_claims:
            logger.info(
                "Recovered pending Scratchpad claims",
                finalized=finalized_claims,
                rolled_back=rolled_back_claims,
            )
        # Before any request or queued prompt can open a chat: moves chat folders.
        folded_workspaces = await fold_duplicate_workspaces(
            manager.workspace_store, settings.resolved_data_dir
        )
        if folded_workspaces:
            logger.info("Folded duplicate workspace registrations", folded=folded_workspaces)
        try:
            # Undo a global skill update interrupted mid-swap. Workspace roots
            # recover when the Store next reads them or on their next install.
            await asyncio.to_thread(recover_skill_installs, data_dir() / "skills")
        except OSError:
            logger.warning("Skill install recovery failed", exc_info=True)
        _app.state.manager = manager
        sio_server.manager = manager
        manager.active_prompt_chat_ids = lambda: set(sio_server._active_chats)
        sio_server.prompt_queue_store = SqlitePromptQueueStore(
            session_factory, on_removed=retire_removed_watch, people_first=is_manager_chat_id,
            combine_wakeups=combine_wakeups, combined_chars=COMBINED_WAKEUP_CHARS,
        )
        manager.manager_thread.submit_prompt = sio_server.submit_managed_prompt
        manager.manager_thread.controls.bind(sio_server)
        manager.manager_thread.worker_events.submit = sio_server.submit_manager_feedback
        manager.manager_thread.worker_events.snapshot = sio_server.stream_store.load if sio_server.stream_store else None
        async def _wake_manager_queue(chat_id: str) -> None:
            await sio_server._start_next_queued_prompt("", chat_id)

        manager.manager_thread.worker_events.wake = _wake_manager_queue
        publish_startup_phase(settings, "recovering_prompts")
        await sio_server.recover_prompt_queue()
        await manager.recover_background_tasks()
        global_mcp.set_streaming_probe(manager.has_streaming_agents)

        publish_startup_phase(settings, "initializing_services")
        # Composition root for the control-plane event app: build instances,
        # override the event-handler dependency providers, include the domain
        # routers, then start delivery. Socket.IO is just one subscriber.
        socket_emitter = SioSocketEmitter(sio_server)
        saga_dedup = SagaDedup()
        runtime_events.dependency_overrides[get_session_manager] = lambda: manager
        runtime_events.dependency_overrides[get_socket_emitter] = lambda: socket_emitter
        runtime_events.dependency_overrides[get_saga_dedup] = lambda: saga_dedup
        runtime_events.dependency_overrides[get_runtime_settings] = lambda: settings
        runtime_events.include_router(workspace_events)
        runtime_events.include_router(chat_title_events)
        runtime_events.include_router(chat_preferences_events)
        runtime_events.include_router(mcp_events)
        runtime_events.include_router(network_events)
        runtime_events.include_router(auth_events)
        runtime_events.include_router(chatlifecycle_events)
        runtime_events.include_router(scheduler_events)
        # A finished turn, the network or sign-in coming back re-check the
        # scheduler's "every" jobs that asked (wake_on); a no-op until the
        # scheduler starts further down. Also forwards job metrics to clients.
        for router in scheduler_routers:
            runtime_events.include_router(router)
        await runtime_events.start()
        resources.push_async_callback(runtime_events.close)
        _app.state.runtime_events = runtime_events
        workspace_publisher = WorkspacePublisher(runtime_events)
        mcp_connection_tracker = McpConnectionTracker(publisher=McpPublisher(runtime_events))
        _app.state.mcp_connection_tracker = mcp_connection_tracker

        service_locator = None
        if settings.registry_url:
            from zod_sdk.discovery.locator import ServiceLocator, set_default_locator

            service_locator = ServiceLocator(
                # On the process transport, like every runtime request.
                settings.registry_url, http_client_factory=make_http_client,
            )
            set_default_locator(service_locator)
            resources.push_async_callback(service_locator.close)
            resources.callback(set_default_locator, None)

        # Store auth token for the security dep
        _app.state.expected_auth_token = auth_token

        # Start the LRU idle-sweep so chats inactive past the TTL get their
        # MCP subprocesses suspended without waiting for a client action.
        await manager.chat_agents.start_idle_sweep()
        resources.push_async_callback(manager.chat_agents.stop_idle_sweep)

        # Broadcast each chat's running background-task count on change (covers
        # tasks that auto-exit while the chat is idle).
        await manager.start_background_task_poll()
        resources.push_async_callback(manager.stop_background_task_poll)

        # Shared retrieval runs without Coordinator sessions or model turns.
        manager.chat_context_index.start()
        resources.push_async_callback(manager.chat_context_index.close)

        # Periodic workspace TTL sweep — previously a one-shot check scheduled
        # per workspace creation, so idle workspaces (MCP processes, watch
        # loops) could linger indefinitely when nothing new was created.
        manager.workspace_registry.start_stale_sweep()
        resources.push_async_callback(manager.workspace_registry.stop_stale_sweep)

        # Scheduler: APScheduler as trigger engine; scheduled_task rows are
        # the source of truth and are re-registered here on every boot.
        scheduler_service = SchedulerService(
            store=SchedulerTaskStore(session_factory),
            session_manager=manager,
            settings=settings,
            publisher=SchedulerPublisher(runtime_events),
            chat_stream=SchedulerChatStream(sio_server),
        )
        _app.state.scheduler = scheduler_service
        await scheduler_service.start()
        from local_runtime.manager.scheduling import ManagerSchedules

        manager.manager_thread.schedules = ManagerSchedules(manager.manager_thread, scheduler_service)
        # Chats reach the scheduler through their agent tools, built far from
        # the app state; hand the running service over to them.
        scheduler_agent_tools.install(scheduler_service)
        # The application scheduler: one instance, and every recurring job
        # declared by the module that owns it. Task modules are imported above
        # so their declarations exist before the start; the start adds them to
        # APScheduler's in-memory store and catches up from the state table.
        #
        # Maintenance must never cost the user their chats. A corrupt
        # scheduler-jobs.db is set aside and replaced; anything else that
        # stops the scheduler starting (a locked state file, an unwritable
        # data folder) fails this block only, logged, and the runtime carries
        # on without scheduled jobs while the start is retried in the
        # background (scheduler/startup.py): what stops a start is usually
        # over in seconds, and this runtime may live for weeks.
        runtime_loop = asyncio.get_running_loop()

        events = runtime_events

        def start_scheduler() -> None:
            app_scheduler.configure(
                data_dir=settings.resolved_data_dir,
                timezone=settings.user_timezone,  # None: the host zone, as elsewhere
                # The same mapping, not a copy: a job's Depends(get_session_manager)
                # resolves exactly as an event handler's does.
                dependency_overrides=events.dependency_overrides,
                # Job counters leave as runtime facts, broadcast to the desktop,
                # which captures them in PostHog; the runtime sends nothing itself.
                metrics=SchedulerMetricsPublisher(events),
                # Jobs are tasks on the scheduler's own event loop, on its own
                # thread. This loop, the runtime's, is where their metrics are
                # delivered, on_runtime calls land and the watchdog timer runs.
                loop=runtime_loop,
            )
            app_scheduler.start()

        # Started in the background, from a worker thread: configure opens the
        # state file and start waits for the scheduler's thread to catch up.
        # Neither may hold up this loop, nor this startup: nothing is awaited
        # here, so a slow or failing scheduler never delays the runtime
        # serving. Stopped from a worker thread too.
        scheduler_startup = SchedulerStartup(
            app_scheduler,
            start_scheduler,
            log_context={"job_store_dir": str(settings.resolved_data_dir)},
        )
        scheduler_startup.start()
        resources.push_async_callback(scheduler_startup.stop)

        # Global MCP pool: non-blocking init (bounded per-server connects);
        # workspaces built before it completes simply union in fewer tools
        # until the connected-fact saga wave invalidates them.
        global_mcp.start()

        # The connectivity monitor owns network IO and failure hysteresis. It
        # feeds its effective link/gateway facts into the Network state machine,
        # keeping turn hold/resume behavior aligned with Desktop gating.
        async def _gateway_reachable_probe() -> bool:
            return gateway_reachable() is not False

        network_probe = NetworkProbe(
            publisher=NetworkPublisher(runtime_events),
            probe_fn=_gateway_reachable_probe,
        )
        _app.state.network_probe = network_probe
        resources.push_async_callback(network_probe.stop)
        start_gateway_health_check(
            gateway_url=settings.api_gateway_url,
            registry_url=settings.registry_url,
            supabase_url=settings.supabase_url,
            supabase_anon_key=settings.supabase_anon_key,
            internet_probe_url=settings.internet_probe_url,
            observer=network_probe.observe_connectivity,
        )
        resources.callback(stop_gateway_health_check)

        # Drive the Auth state machine from the facade's mutation signals. The
        # facade emits bare signal names (no bus knowledge); the tracker maps
        # them to transitions + auth.transitioned facts; the auth saga reacts.
        auth_tracker = AuthTracker(publisher=AuthPublisher(runtime_events))

        # Fire-and-forget lifespan tasks need strong references: an
        # unreferenced task can be garbage-collected mid-flight.
        background_tasks: set[Any] = set()

        async def _close_background_tasks() -> None:
            tasks = list(background_tasks)
            for task in tasks:
                task.cancel()
            if tasks:
                await asyncio.gather(*tasks, return_exceptions=True)

        resources.push_async_callback(_close_background_tasks)

        def _spawn_background(coro: Any) -> None:
            task = asyncio.create_task(coro)
            background_tasks.add(task)
            task.add_done_callback(background_tasks.discard)

        async def _refresh_chat_context_index(current_manager: SessionManager) -> None:
            user_id, _ = await current_manager.auth.effective_identity()
            current_manager.chat_context_index.request_refresh(user_id)

        def _on_auth_signal(signal: str) -> None:
            _spawn_background(auth_tracker.on_signal(signal))
            if signal == "authenticated" and manager is not None:
                _spawn_background(_refresh_chat_context_index(manager))
                _spawn_background(manager.manager_thread.worker_events.recover())
            if signal in {"logged_out", "session_expired"}:
                # Per-user default MCP connections die with the session (user
                # headers are baked into their transports); in-flight runs keep
                # theirs alive via the refcount until the turn ends.
                _spawn_background(global_mcp.defaults.evict_all())

        await manager.start_model_recovery(
            sio_server.resume_model_request, waiting=sio_server.publish_model_recovery_waiting,
        )
        await sio_server.recover_idle_steering()
        _spawn_background(manager.manager_thread.worker_events.recover())
        model_recovery = manager.model_recovery
        assert model_recovery is not None  # started just above
        resources.push_async_callback(model_recovery.close)
        manager.auth.set_auth_event_callback(_on_auth_signal)
        resources.callback(manager.auth.set_auth_event_callback, None)
        _app.state.auth_tracker = auth_tracker
        resources.push_async_callback(sio_server.close)

        # Ask the coding agents for their models now, so the composer does not
        # wait for one to start the first time it is opened.
        _spawn_background(manager.harnesses.warm(cwd=Path.home()))

        try:
            yield
        finally:
            await model_recovery.close()
            await network_probe.stop()
            stop_gateway_health_check()
            scheduler_agent_tools.install(None)
            await scheduler_service.stop()
            await manager.chat_agents.stop_idle_sweep()
            await manager.stop_background_task_poll()
            await manager.workspace_registry.stop_stale_sweep()
            sio_server.prompt_queue_store = None
            # Stop in-flight turns gracefully (persist a clean stopped turn)
            # before hard-closing agents and the DB. Best-effort: never let a
            # drain failure block teardown.
            try:
                preserved_elicitations = set()
                if isinstance(sio_server.stream_store, CachedStreamSessionStore):
                    preserved_elicitations = await sio_server.stream_store.pending_chat_ids(
                        PendingInteractionKind.elicitation
                    )
                preserved_elicitations.update(
                    record.chat_id for record in await manager.recovery_store.pending()
                )
                await manager.drain_active_turns(preserve_chat_ids=preserved_elicitations)
            except Exception:
                logger.warning("Graceful turn drain failed during shutdown", exc_info=True)
            # The exit stack closes agents, MCP, stream storage, then DB
            # connections, including failures before startup reaches yield.
            # The exit stack does not know about our data-directory lock, so
            # release it here -- last, once nothing is still writing.
            _release_data_lock()

    @asynccontextmanager
    async def runtime_lifespan(_app: FastAPI) -> AsyncGenerator[None, None]:
        # Acquire in the actual ASGI worker, after CLI double-fork or reload
        # spawning. Client/version-specific launch locks cannot protect storage.
        with StorageOwner(
            data_root=settings.resolved_data_dir,
            database=settings.db_path,
            runtime_lock=settings.lock_path,
            scope_user_id=settings.scope_user_id,
            port=runtime_port,
            auth_token=auth_token,
        ) as owner:
            _app.state.storage_owner_id = owner.owner_id
            entered = False
            try:
                async with AsyncExitStack() as resources:
                    # Close last, after all clients, even if startup fails.
                    resources.push_async_callback(shutdown_runtime_transport)
                    async with initialized_lifespan(_app, resources):
                        from local_runtime.runtime.startup import publish_startup_phase

                        publish_startup_phase(settings, "waiting_for_health")
                        entered = True
                        yield
            except Exception as exc:
                if entered:
                    raise
                logger.error("Runtime storage initialization failed", error=str(exc), exc_info=True)
                _app.state.manager = None
                sio_server.manager = None
                sio_server.prompt_queue_store = None
                _app.state.startup_error = {
                    "code": "runtime_storage_initialization_failed",
                    "message": "Runtime storage could not be opened. Original data was preserved.",
                    "details": {
                        "error": str(exc),
                        **({"cause_code": "runtime_storage_owned", **exc.envelope()["details"]}
                           if isinstance(exc, StorageOwnedError) else {}),
                    },
                }
                yield
            finally:
                _app.state.storage_owner_id = None
                sio_server.stream_store = InMemoryStreamSessionStore()
                sio_server.manager = None
                sio_server.prompt_queue_store = None

    # Local runtime keeps its own request-id middleware, error envelope, and
    # health/ready routes (the desktop client depends on their exact shape).
    # ZodService is used here only as a thin shell to share construction
    # ergonomics; auth is the runtime's in-memory token model, not OIDC.
    #
    # observability=ObservabilityConfig.disabled() is a HARD requirement: this
    # process runs on the user's machine. We must never expose /metrics, never
    # start an OTel exporter (even if a stray OTEL_EXPORTER_OTLP_ENDPOINT is in
    # the user's env), never reconfigure stdlib logging globally. Do not "fix"
    # this -- there is a regression test guarding it.
    fastapi_app = ZodService(
        title="Zod Local Runtime",
        version=get_runtime_version(),
        description=(
            "Local daemon that hosts the agent loop, MCP servers, and chat store. "
            "Spoken to over HTTP + Socket.IO by desktop, CLI, VS Code extension, "
            "and any other client through the shared `zod-runtime-bindings` library."
        ),
        cors=None,
        install_request_id=False,
        install_access_log=False,
        install_exception_handlers=False,
        install_health=False,
        install_discovery=False,
        observability=ObservabilityConfig.disabled(),
        lifespan=runtime_lifespan,
    )

    install_error_handlers(fastapi_app)

    @fastapi_app.middleware("http")
    async def client_version_middleware(request: Request, call_next: Callable[[Request], Awaitable[Response]]) -> Response:
        exempt_prefixes = ("/health", "/ready", "/docs", "/openapi.json", "/api/runtime/shutdown")
        if not request.url.path.startswith(exempt_prefixes):
            startup_error = getattr(request.app.state, "startup_error", None)
            if startup_error is not None:
                return JSONResponse(status_code=503, content=startup_error)
            mismatch = check_client_compatibility(
                client_name=request.headers.get(CLIENT_NAME_HEADER),
                client_version=request.headers.get(CLIENT_VERSION_HEADER),
                client_variant=request.headers.get(CLIENT_VARIANT_HEADER),
            )
            if mismatch is not None:
                return JSONResponse(status_code=409, content=mismatch.envelope())
        return await call_next(request)

    # Health and browser OAuth use no transport token. The callback still
    # requires the auth service's code and matching login handle/state.
    fastapi_app.include_router(health_router)
    fastapi_app.include_router(browser_auth_router)

    # Bearer-exempt BY DESIGN, like the shim: ACP agents (Qoder) call Zod's
    # tools here with a per-chat grant token, never the runtime bearer token.
    # See local_runtime/acp/tool_bridge.py.
    fastapi_app.mount(TOOL_BRIDGE_PATH, acp_tools.asgi)

    # Auth-protected routes — the require_auth_token dep is a no-op when
    # auth_token is None (daemon started without --require-auth).
    auth_deps = [Depends(require_auth_token)]
    fastapi_app.include_router(activity_router, dependencies=auth_deps)
    fastapi_app.include_router(llm_router, dependencies=auth_deps)
    fastapi_app.include_router(models_router, dependencies=auth_deps)
    fastapi_app.include_router(recovery_settings_router, dependencies=auth_deps)
    fastapi_app.include_router(gateway_settings_router, dependencies=auth_deps)
    fastapi_app.include_router(auth_router, dependencies=auth_deps)
    fastapi_app.include_router(execution_harnesses_router, dependencies=auth_deps)
    fastapi_app.include_router(acp_agents_router, dependencies=auth_deps)
    fastapi_app.include_router(marketplace_router, dependencies=auth_deps)
    fastapi_app.include_router(mcp_router, dependencies=auth_deps)
    fastapi_app.include_router(mcp_apps_router, dependencies=auth_deps)
    fastapi_app.include_router(desktop_mcp_router, dependencies=auth_deps)
    fastapi_app.include_router(skills_router, dependencies=auth_deps)
    fastapi_app.include_router(prompts_router, dependencies=auth_deps)
    fastapi_app.include_router(profile_router, dependencies=auth_deps)
    fastapi_app.include_router(workspace_templates_router, dependencies=auth_deps)
    fastapi_app.include_router(handoff_router, dependencies=auth_deps)
    fastapi_app.include_router(chats_router, dependencies=auth_deps)
    fastapi_app.include_router(scheduler_router, dependencies=auth_deps)
    fastapi_app.include_router(all_chats_router, dependencies=auth_deps)
    fastapi_app.include_router(chat_recovery_router, dependencies=auth_deps)
    fastapi_app.include_router(customization_router, dependencies=auth_deps)
    fastapi_app.include_router(memory_router, dependencies=auth_deps)
    fastapi_app.include_router(todo_router, dependencies=auth_deps)
    fastapi_app.include_router(plans_router, dependencies=auth_deps)
    fastapi_app.include_router(artifacts_router, dependencies=auth_deps)
    fastapi_app.include_router(workspaces_router, dependencies=auth_deps)
    fastapi_app.include_router(filesystem_router, dependencies=auth_deps)
    fastapi_app.include_router(git_router, dependencies=auth_deps)
    fastapi_app.include_router(git_catalog_router, dependencies=auth_deps)
    fastapi_app.include_router(storage_router, dependencies=auth_deps)
    fastapi_app.include_router(bots_router, dependencies=auth_deps)
    fastapi_app.include_router(manager_thread_router, dependencies=auth_deps)
    fastapi_app.include_router(scratchpad_router, dependencies=auth_deps)
    fastapi_app.include_router(mr_hub_router, dependencies=auth_deps)

    # Install CORS after runtime-specific middleware so it stays outermost.
    # The desktop dev renderer runs on Vite (localhost:5173) while the runtime
    # binds to 127.0.0.1:{port}; early compatibility/startup responses still
    # need CORS headers or the browser masks them as generic CORS failures.
    install_cors(
        fastapi_app,
        CORSConfig(
            allow_origins=["*"],
            allow_credentials=False,
            allow_methods=["*"],
            allow_headers=["*"],
            expose_headers=["X-Request-ID", INDEX_PENDING_HEADER],
        ),
    )

    return sio_server.as_asgi(fastapi_app)


def create_dev_app() -> ASGIApp:
    from local_runtime.cli.lock_records import _read_lock

    settings = get_settings()
    lock = _read_lock(settings.lock_path) or {}
    token = lock.get("token") if lock.get("reload") else None
    return create_runtime_app(settings, auth_token=token if isinstance(token, str) else None,
                              runtime_port=lock.get("port") if lock.get("reload") else None)
