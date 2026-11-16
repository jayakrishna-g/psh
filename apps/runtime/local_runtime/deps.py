"""FastAPI dependency providers for the runtime daemon.

Typed ``Depends()`` providers replace the ``request.app.state.manager``
anti-pattern throughout the route layer.  Each provider is a thin function
that pulls a typed object from ``app.state``; route signatures declare their
needs via ``Annotated[T, Depends(get_...)]`` aliases defined at the bottom.
"""

from __future__ import annotations

from typing import Annotated

from fastapi import Depends, HTTPException, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from local_runtime.auth.facade import AuthFacade
from local_runtime.bots.service import BotCompletionsService
from local_runtime.chat.repository import ChatRepository
from local_runtime.chat.sessions import SessionManager
from local_runtime.gateway.proxy import GatewayProxy
from local_runtime.llm.registry import LlmRegistry
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.persistence.sql.workspace_store import WorkspaceStore
from local_runtime.settings import RuntimeSettings
from local_runtime.workspace.registry import WorkspaceRegistry

# ── Provider functions ──────────────────────────────────────────────────────


def get_session_manager(request: Request) -> SessionManager:
    return request.app.state.manager


def get_session_manager_optional(request: Request) -> SessionManager | None:
    return getattr(request.app.state, "manager", None)


def get_auth_facade(request: Request) -> AuthFacade:
    manager: SessionManager = request.app.state.manager
    return manager.auth


def get_gateway_proxy(request: Request) -> GatewayProxy:
    manager: SessionManager = request.app.state.manager
    return manager.gateway


def get_llm_registry(request: Request) -> LlmRegistry:
    manager: SessionManager = request.app.state.manager
    return manager.llm_registry


def get_workspace_registry(request: Request) -> WorkspaceRegistry:
    manager: SessionManager = request.app.state.manager
    return manager.workspace_registry


def get_settings(request: Request) -> RuntimeSettings:
    manager: SessionManager = request.app.state.manager
    return manager.settings


def get_workspace_store(request: Request) -> WorkspaceStore:
    manager: SessionManager = request.app.state.manager
    return manager.workspace_store


def get_chat_repository(request: Request) -> ChatRepository:
    manager: SessionManager = request.app.state.manager
    return manager.chat_repository


def get_message_store(request: Request) -> MessageStore:
    manager: SessionManager = request.app.state.manager
    return manager.message_store


def get_bot_completions_service(request: Request) -> BotCompletionsService:
    manager: SessionManager = request.app.state.manager
    return manager.bots


# ── Security ────────────────────────────────────────────────────────────────

_bearer_scheme = HTTPBearer(auto_error=False)


async def require_auth_token(
    request: Request,
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(_bearer_scheme)],
) -> None:
    """Validate bearer token when the runtime was started with ``--require-auth``.

    Health/ready endpoints are exempt — they are mounted without this dep.
    """
    expected: str | None = getattr(request.app.state, "expected_auth_token", None)
    if expected is None:
        return  # auth not required
    if credentials is None or credentials.credentials != expected:
        raise HTTPException(
            status_code=401,
            detail={
                "code": "runtime_transport_unauthorized",
                "message": "Missing or invalid bearer token",
                "request_id": getattr(request.state, "request_id", ""),
            },
        )


# ── Annotated aliases ───────────────────────────────────────────────────────

BotCompletionsServiceDep = Annotated[BotCompletionsService, Depends(get_bot_completions_service)]

SessionManagerDep = Annotated[SessionManager, Depends(get_session_manager)]
SessionManagerOptionalDep = Annotated[SessionManager | None, Depends(get_session_manager_optional)]
AuthFacadeDep = Annotated[AuthFacade, Depends(get_auth_facade)]
GatewayProxyDep = Annotated[GatewayProxy, Depends(get_gateway_proxy)]
LlmRegistryDep = Annotated[LlmRegistry, Depends(get_llm_registry)]
WorkspaceRegistryDep = Annotated[WorkspaceRegistry, Depends(get_workspace_registry)]
SettingsDep = Annotated[RuntimeSettings, Depends(get_settings)]
WorkspaceStoreDep = Annotated[WorkspaceStore, Depends(get_workspace_store)]
ChatRepositoryDep = Annotated[ChatRepository, Depends(get_chat_repository)]
MessageStoreDep = Annotated[MessageStore, Depends(get_message_store)]
AuthTokenDep = Annotated[None, Depends(require_auth_token)]


WORKSPACE_NOT_FOUND = "workspace_not_found"


async def workspace_not_found(store: WorkspaceStore, workspace_id: str) -> HTTPException:
    """The 404 for an unregistered workspace, naming where a folded one went.

    ``details.moved_to`` lets a client that still holds a folded ID swap in
    the one its chats moved to (issue #335).
    """
    detail: dict[str, str] = {
        "code": WORKSPACE_NOT_FOUND,
        "message": "Workspace not found",
        "workspace_id": workspace_id,
    }
    moved_to = await store.moved_to(workspace_id)
    if moved_to is not None:
        detail["moved_to"] = moved_to
        detail["message"] = f"Workspace {workspace_id} was merged into {moved_to}"
    return HTTPException(status_code=404, detail=detail)


async def require_workspace(workspace_id: str, store: WorkspaceStoreDep) -> None:
    """Reject an unregistered workspace instead of answering for it.

    Without it a listing for an unknown ID is an empty list, which a client
    renders as "no chats".
    """
    try:
        await store.get(workspace_id)
    except KeyError:
        raise await workspace_not_found(store, workspace_id) from None


RequireWorkspace = Depends(require_workspace)
