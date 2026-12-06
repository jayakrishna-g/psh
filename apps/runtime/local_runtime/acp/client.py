"""Generic ACP client: sessions, ordered updates, permissions, and cancellation."""

from __future__ import annotations

import asyncio
from collections import defaultdict, deque
from collections.abc import Awaitable, Callable
from contextlib import suppress
from dataclasses import dataclass, field
from pathlib import Path
from types import TracebackType
from typing import Any, cast

from acp import PROTOCOL_VERSION, Client, RequestError, connect_to_agent
from acp.client.connection import ClientSideConnection
from acp.connection import StreamDirection, StreamEvent
from acp.helpers import text_block
from acp.schema import (
    ClientCapabilities,
    Implementation,
    InitializeResponse,
    LoadSessionResponse,
    NewSessionResponse,
    PromptResponse,
    RequestPermissionRequest,
    RequestPermissionResponse,
    SessionNotification,
    SetSessionConfigOptionResponse,
)
from pydantic import ValidationError

from local_runtime.acp.config import AcpHarnessConfig
from local_runtime.acp.process import AcpProcess

UpdateHandler = Callable[[SessionNotification], Awaitable[None]]
PermissionHandler = Callable[[RequestPermissionRequest], Awaitable[RequestPermissionResponse]]
# (session id, message, the form's JSON Schema, the tool call it belongs to)
ElicitationHandler = Callable[[str, str, dict[str, Any], str | None], Awaitable[dict[str, Any]]]


@dataclass(frozen=True)
class AcpSession:
    session_id: str
    cwd: Path
    setup: NewSessionResponse | LoadSessionResponse
    replayed_updates: tuple[SessionNotification, ...] = ()


@dataclass
class _SessionState:
    session: AcpSession
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    dispatched: asyncio.Event = field(default_factory=asyncio.Event)
    cancelled: asyncio.Event = field(default_factory=asyncio.Event)
    active: asyncio.Task | None = None


class _Callbacks:
    def __init__(self, owner: AcpClient) -> None:
        self.owner = owner
        self.locks: dict[str, asyncio.Lock] = defaultdict(asyncio.Lock)
        self.incoming: dict[str, deque[asyncio.Future]] = defaultdict(deque)
        self.pending: dict[str, set[asyncio.Future]] = defaultdict(set)
        self.replay: dict[str, list[SessionNotification]] = {}
        self.errors: dict[str, tuple[str, Exception]] = {}

    def __getattr__(self, name: str) -> Callable[..., Awaitable[Any]]:
        handler = self.owner._host_methods.get(name)
        if handler is None:
            raise AttributeError(name)

        async def invoke(**params: Any) -> Any:
            if params.get("session_id") not in self.owner._sessions:
                raise RequestError.invalid_params({"details": "Unknown ACP session"})
            return await handler(**params)

        return invoke

    def observe(self, event: StreamEvent) -> None:
        message = event.message
        params = message.get("params") or {}
        session_id = params.get("sessionId")
        if not isinstance(session_id, str):
            return
        if (
            event.direction == StreamDirection.INCOMING
            and message.get("method") == "session/update"
        ):
            try:
                SessionNotification.model_validate(params)
            except ValidationError as error:
                self.errors.setdefault(session_id, ("session update", error))
                return
            completed = asyncio.get_running_loop().create_future()
            self.incoming[session_id].append(completed)
            self.pending[session_id].add(completed)
        elif (
            event.direction == StreamDirection.OUTGOING
            and message.get("method") == "session/prompt"
        ):
            if state := self.owner._sessions.get(session_id):
                state.dispatched.set()

    async def flush(self, session_id: str) -> None:
        if pending := tuple(self.pending[session_id]):
            await asyncio.gather(*(asyncio.shield(future) for future in pending))

    async def session_update(self, session_id: str, update: Any, **kwargs: Any) -> None:
        completed = self.incoming[session_id].popleft()
        try:
            async with self.locks[session_id]:
                notice = SessionNotification(
                    session_id=session_id, update=update, field_meta=kwargs or None
                )
                if session_id in self.replay:
                    self.replay[session_id].append(notice)
                elif self.owner.on_update is not None:
                    try:
                        await self.owner.on_update(notice)
                    except Exception as error:
                        self.errors.setdefault(session_id, ("update", error))
        finally:
            completed.set_result(None)
            self.pending[session_id].discard(completed)

    async def request_permission(
        self,
        session_id: str,
        tool_call: Any,
        options: list[Any],
        **kwargs: Any,
    ) -> RequestPermissionResponse:
        denied = RequestPermissionResponse.model_validate({"outcome": {"outcome": "cancelled"}})
        if self.owner.on_permission is None or session_id not in self.owner._sessions:
            return denied
        state = self.owner._sessions[session_id]
        if state.active is None or state.cancelled.is_set():
            return denied
        request = RequestPermissionRequest(
            session_id=session_id,
            tool_call=tool_call,
            options=options,
            field_meta=kwargs or None,
        )
        decision = asyncio.ensure_future(self.owner.on_permission(request))
        cancelled = asyncio.create_task(state.cancelled.wait())
        try:
            await asyncio.wait({decision, cancelled}, return_when=asyncio.FIRST_COMPLETED)
            if state.cancelled.is_set():
                return denied
            response = RequestPermissionResponse.model_validate(await decision)
        except Exception as error:
            self.errors.setdefault(session_id, ("permission", error))
            return denied
        finally:
            decision.cancel()
            cancelled.cancel()
            await asyncio.gather(decision, cancelled, return_exceptions=True)
        if response.outcome.outcome == "selected":
            if response.outcome.option_id not in {option.option_id for option in options}:
                return denied
        return response

    async def create_elicitation(self, message: str, mode: Any, **kwargs: Any) -> dict[str, Any]:
        """A form the agent wants filled in (its own questions, say), during a turn."""
        cancel = {"action": "cancel"}
        schema = getattr(mode, "requested_schema", None)
        handler = self.owner.on_elicitation
        session_id: str | None = getattr(mode, "session_id", None)
        if session_id is None:
            # A form tied to a request rather than a session: the turn running now.
            active = [
                key for key, state in self.owner._sessions.items() if state.active is not None
            ]
            session_id = active[0] if len(active) == 1 else None
        state = self.owner._sessions.get(session_id) if session_id else None
        if handler is None or schema is None or state is None or session_id is None:
            return {"action": "decline"}
        if state.active is None or state.cancelled.is_set():
            return cancel
        raw = schema.model_dump(mode="json", by_alias=True, exclude_none=True)
        answer = asyncio.ensure_future(
            handler(session_id, message, raw, getattr(mode, "tool_call_id", None))
        )
        cancelled = asyncio.create_task(state.cancelled.wait())
        try:
            await asyncio.wait({answer, cancelled}, return_when=asyncio.FIRST_COMPLETED)
            if state.cancelled.is_set():
                return cancel
            return await answer
        except Exception as error:
            self.errors.setdefault(session_id, ("elicitation", error))
            return cancel
        finally:
            answer.cancel()
            cancelled.cancel()
            await asyncio.gather(answer, cancelled, return_exceptions=True)


class AcpClient:
    """One explicitly launched ACP harness; sessions share its owned connection.

    The caller owns transcript persistence and presentation. No native ChatAgent,
    model, gateway, app authentication, or runtime startup is constructed here.
    Filesystem and terminal capabilities require explicitly injected host callbacks.
    """

    def __init__(
        self,
        config: AcpHarnessConfig,
        *,
        on_update: UpdateHandler | None = None,
        on_permission: PermissionHandler | None = None,
        on_elicitation: ElicitationHandler | None = None,
        host: object | None = None,
        client_capabilities: ClientCapabilities | None = None,
    ) -> None:
        self.config = config
        self.on_update = on_update
        self.on_permission = on_permission
        self.on_elicitation = on_elicitation
        self.client_capabilities = (client_capabilities or ClientCapabilities()).model_copy(
            deep=True
        )
        self._host_methods = self._validate_host(host)
        self._process = AcpProcess(config)
        self._connection: ClientSideConnection | None = None
        self._initialize_result: InitializeResponse | None = None
        self._sessions: dict[str, _SessionState] = {}
        self._callbacks = _Callbacks(self)
        self._closed = False
        self._entered = False
        self._close_task: asyncio.Task[None] | None = None

    def _validate_host(self, host: object | None) -> dict[str, Callable]:
        capabilities = self.client_capabilities
        if capabilities.model_fields_set - {"fs", "terminal", "elicitation", "auth", "field_meta"}:
            raise ValueError(
                "Only filesystem, terminal, elicitation and auth capability overrides are supported"
            )
        if capabilities.elicitation is not None and self.on_elicitation is None:
            raise ValueError("Advertised ACP elicitation requires an elicitation handler")
        methods = []
        if capabilities.fs is not None:
            if capabilities.fs.read_text_file:
                methods.append("read_text_file")
            if capabilities.fs.write_text_file:
                methods.append("write_text_file")
        if capabilities.terminal:
            methods.extend(
                [
                    "create_terminal",
                    "terminal_output",
                    "wait_for_terminal_exit",
                    "kill_terminal",
                    "release_terminal",
                ]
            )
        handlers = {}
        for name in methods:
            handler = getattr(host, name, None)
            if not callable(handler):
                raise ValueError(f"Advertised ACP capability requires a host callback: {name}")
            handlers[name] = handler
        return handlers

    @property
    def initialize_result(self) -> InitializeResponse:
        if self._initialize_result is None:
            raise RuntimeError("The ACP client has not initialized")
        return self._initialize_result

    async def __aenter__(self) -> AcpClient:
        if self._entered or self._closed:
            raise RuntimeError("The ACP client has already been entered or closed")
        self._entered = True
        try:
            process = await self._process.start()
            self._connection = connect_to_agent(
                # Host methods are supplied dynamically after capability validation.
                cast(Client, self._callbacks),
                process.stdin,
                process.stdout,
                observers=[self._callbacks.observe],
                # Form elicitation (agents asking the user, as Claude's
                # AskUserQuestion does) is still in the unstable schema.
                use_unstable_protocol=self.client_capabilities.elicitation is not None,
            )
            async with asyncio.timeout(self.config.request_timeout):
                result = await self._connection.initialize(
                    protocol_version=PROTOCOL_VERSION,
                    client_capabilities=self.client_capabilities,
                    client_info=Implementation(name="cairnly", version="acp-spike"),
                )
            if result.protocol_version != PROTOCOL_VERSION:
                raise RuntimeError(f"Unsupported ACP protocol version: {result.protocol_version}")
            self._initialize_result = result
            return self
        except BaseException:
            await self.close()
            raise

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        await self.close()

    @property
    def connected(self) -> bool:
        """Whether a request can still reach the agent; a crashed agent is not."""
        return not self._closed and self._connection is not None and self._process.alive

    def _connected(self) -> ClientSideConnection:
        if self._closed or self._connection is None:
            raise ConnectionError("The ACP client is not connected")
        return self._connection

    def _session(self, session_id: str) -> _SessionState:
        self._connected()
        if session_id not in self._sessions:
            raise ValueError("The ACP session is not owned by this client")
        return self._sessions[session_id]

    async def new_session(
        self, cwd: Path | str, *, mcp_servers: list[Any] | None = None
    ) -> AcpSession:
        root = self._workspace_root(cwd)
        async with asyncio.timeout(self.config.request_timeout):
            result = await self._connected().new_session(
                cwd=str(root), mcp_servers=mcp_servers or []
            )
        if result.session_id in self._sessions or result.session_id in self._callbacks.replay:
            await self.close()
            raise RuntimeError("The ACP harness returned a duplicate session ID")
        session = AcpSession(session_id=result.session_id, cwd=root, setup=result)
        self._sessions[session.session_id] = _SessionState(session)
        return session

    async def load_session(
        self,
        session_id: str,
        cwd: Path | str,
        *,
        mcp_servers: list[Any] | None = None,
    ) -> AcpSession:
        capabilities = self.initialize_result.agent_capabilities
        if capabilities is None or not capabilities.load_session:
            raise RuntimeError("This ACP harness does not advertise session/load")
        if session_id in self._sessions or session_id in self._callbacks.replay:
            raise ValueError("The ACP session is already loaded or loading")
        root = self._workspace_root(cwd)
        self._callbacks.replay[session_id] = []
        try:
            async with asyncio.timeout(self.config.request_timeout):
                result = await self._connected().load_session(
                    session_id=session_id,
                    cwd=str(root),
                    mcp_servers=mcp_servers or [],
                )
                await self._callbacks.flush(session_id)
            session = AcpSession(
                session_id=session_id,
                cwd=root,
                setup=result,
                replayed_updates=tuple(self._callbacks.replay[session_id]),
            )
            self._sessions[session_id] = _SessionState(session)
            return session
        finally:
            self._callbacks.replay.pop(session_id, None)

    @staticmethod
    def _workspace_root(cwd: Path | str) -> Path:
        root = Path(cwd).resolve(strict=True)
        if not root.is_dir():
            raise ValueError("The ACP working directory must be a directory")
        return root

    async def set_config_option(
        self, session_id: str, config_id: str, value: str | bool
    ) -> SetSessionConfigOptionResponse:
        self._session(session_id)
        async with asyncio.timeout(self.config.request_timeout):
            return await self._connected().set_config_option(
                config_id=config_id, session_id=session_id, value=value
            )

    async def set_mode(self, session_id: str, mode_id: str) -> None:
        self._session(session_id)
        async with asyncio.timeout(self.config.request_timeout):
            await self._connected().set_session_mode(mode_id=mode_id, session_id=session_id)

    async def authenticate(self, method_id: str, *, timeout: float = 600) -> None:
        """Ask the agent to sign in with one of its methods (it may open a browser)."""
        async with asyncio.timeout(timeout):
            await self._connected().authenticate(method_id=method_id)

    async def close_session(self, session_id: str) -> None:
        """End a session the agent advertises it can close; otherwise just forget it."""
        self._session(session_id)
        capabilities = self.initialize_result.agent_capabilities
        sessions = capabilities.session_capabilities if capabilities is not None else None
        try:
            if sessions is not None and sessions.close is not None:
                async with asyncio.timeout(self.config.request_timeout):
                    await self._connected().close_session(session_id=session_id)
        finally:
            self._sessions.pop(session_id, None)

    async def prompt(
        self,
        session_id: str,
        prompt: str | list[Any],
        *,
        timeout: float | None = None,
    ) -> PromptResponse:
        blocks = [text_block(prompt)] if isinstance(prompt, str) else prompt
        state = self._session(session_id)
        async with state.lock:
            connection = self._connected()
            state.dispatched.clear()
            state.cancelled.clear()
            self._callbacks.errors.pop(session_id, None)
            state.active = asyncio.create_task(
                connection.prompt(session_id=session_id, prompt=blocks),
                name=f"acp-prompt:{session_id}",
            )
            try:
                async with asyncio.timeout(timeout):
                    result = await asyncio.shield(state.active)
                if failure := self._callbacks.errors.pop(session_id, None):
                    kind, error = failure
                    raise RuntimeError(f"ACP {kind} callback failed") from error
                return result
            except asyncio.CancelledError:
                if self._closed:
                    current = asyncio.current_task()
                    if current is not None and current.cancelling():
                        raise
                    raise ConnectionError("The ACP harness connection was closed") from None
                await self.cancel(session_id)
                raise
            except TimeoutError:
                await self.cancel(session_id)
                raise
            finally:
                state.active = None

    async def cancel(self, session_id: str) -> bool:
        state = self._session(session_id)
        task = state.active
        if task is None or task.done():
            return False
        dispatched = asyncio.create_task(state.dispatched.wait())
        try:
            try:
                async with asyncio.timeout(self.config.cancel_timeout):
                    await asyncio.wait({task, dispatched}, return_when=asyncio.FIRST_COMPLETED)
                    if task.done():
                        return False
                    state.cancelled.set()
                    await self._connected().cancel(session_id=session_id)
                    await asyncio.shield(task)
            except TimeoutError:
                await self.close()
                raise TimeoutError(
                    "ACP cancellation timed out; the harness process was stopped"
                ) from None
            return True
        finally:
            dispatched.cancel()
            await asyncio.gather(dispatched, return_exceptions=True)

    async def close(self) -> None:
        if self._close_task is None:
            self._closed = True
            self._close_task = asyncio.create_task(self._close(), name="acp-close")
        try:
            await asyncio.shield(self._close_task)
        except asyncio.CancelledError:
            await self._close_task
            raise

    async def _close(self) -> None:
        active = [state.active for state in self._sessions.values() if state.active is not None]
        for state in self._sessions.values():
            state.cancelled.set()
        for task in active:
            task.cancel()
        try:
            if self._connection is not None:
                with suppress(TimeoutError):
                    async with asyncio.timeout(self.config.shutdown_timeout):
                        await self._connection.close()
        finally:
            await self._process.close()
            await asyncio.gather(*active, return_exceptions=True)
