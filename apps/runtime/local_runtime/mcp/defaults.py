"""Runtime-owned default MCP servers.

These servers are capabilities owned by the local runtime, not editable
``mcp.json`` entries.  Keep behavior and UI metadata in this module so every
surface agrees about what the runtime enables by default.
"""

from __future__ import annotations

import base64
import os
from collections.abc import AsyncGenerator, Awaitable, Mapping
from dataclasses import dataclass
from typing import Any, Protocol
from urllib.parse import urlparse

import httpx2
import structlog

logger = structlog.get_logger(__name__)

# MR Hub MCP — exposes GitLab MR list/diff/comment tools. Defaults to the
# local mr-hub stack (port 8003) so a single-host dev setup works; production
# overrides via MR_HUB_MCP_URL.
#: Read timeout between MCP messages for a default server (pydantic-ai's
#: default).
MCP_HTTP_READ_TIMEOUT_SECONDS = 5 * 60.0

MR_HUB_SERVER_ID = "mr_hub_mcp"
MR_HUB_MCP_URL = os.environ.get("MR_HUB_MCP_URL", "http://127.0.0.1:8003/mcp")


def _runtime_api_gateway_url() -> str | None:
    explicit = (
        os.environ.get("RUNTIME_API_GATEWAY_URL")
        or os.environ.get("API_GATEWAY_URL")
        or ""
    ).strip()
    if explicit:
        return explicit.rstrip("/")
    try:
        from local_runtime.settings import get_settings

        gateway = get_settings().api_gateway_url
    except Exception:
        gateway = None
    if gateway:
        return str(gateway).rstrip("/")
    return None


def resolve_mr_hub_mcp_url(configured_url: str) -> str:
    explicit = os.environ.get("MR_HUB_MCP_URL", "").strip()
    if explicit:
        return explicit
    gateway = _runtime_api_gateway_url()
    if gateway:
        return f"{gateway}/mr-hub/mcp"
    return configured_url


def _uses_remote_gateway(url: str) -> bool:
    host = (urlparse(url).hostname or "").lower()
    return host not in {"127.0.0.1", "localhost", "::1", ""}


@dataclass(frozen=True, slots=True)
class RuntimeDefaultMCPServer:
    server_id: str
    display_name: str
    description: str
    url: str
    tool_prefix: str
    category: str = "knowledge"
    tags: tuple[str, ...] = ()
    author: str = "Runtime"
    source: str = "runtime"
    transport: str = "streamable-http"
    service_category: str = "mcp_server"
    server_type: str = "mcp_server"
    timeout: float = 30.0
    enabled_by_default: bool = True
    runtime_managed: bool = True
    readonly: bool = True
    requires_authenticated_user: bool = True
    send_authenticated_user_headers: bool = False
    # Prompt guidance contributed to the system prompt, but only when this
    # server's toolset is actually built (auth present, not disabled). Keeps
    # tool-routing nudges out of context when the tool isn't available.
    instructions: str | None = None

    def is_available_for_auth(self, *, authenticated_cairnly_user_id: str | None) -> bool:
        return bool(authenticated_cairnly_user_id) or not self.requires_authenticated_user

    def is_enabled(
        self,
        *,
        authenticated_cairnly_user_id: str | None,
        disabled_server_ids: set[str] | None = None,
        enabled_server_ids: set[str] | None = None,
    ) -> bool:
        """Opt-out for defaults; opt-in for servers that ship disabled.

        ``enabled_by_default=False`` servers (MR Hub) stay off until the chat's
        composer preferences name them in ``enabled_server_ids``.
        """
        if not self.is_available_for_auth(
            authenticated_cairnly_user_id=authenticated_cairnly_user_id
        ):
            return False
        if self.server_id in (disabled_server_ids or set()):
            return False
        if self.enabled_by_default:
            return True
        return self.server_id in (enabled_server_ids or set())

    def metadata(
        self,
        *,
        authenticated_cairnly_user_id: str | None = None,
        disabled_server_ids: set[str] | None = None,
    ) -> dict[str, Any]:
        available_for_auth = self.is_available_for_auth(
            authenticated_cairnly_user_id=authenticated_cairnly_user_id
        )
        enabled = available_for_auth and self.server_id not in (disabled_server_ids or set())
        payload: dict[str, Any] = {
            "id": self.server_id,
            "server_id": self.server_id,
            "name": self.display_name,
            "display_name": self.display_name,
            "description": self.description,
            "category": self.category,
            "tags": list(self.tags),
            "author": self.author,
            "source": self.source,
            "transport": self.transport,
            "service_category": self.service_category,
            "server_type": self.server_type,
            "url": self.url,
            "endpoint_url": self.url,
            "enabled": enabled,
            "enabled_by_default": self.enabled_by_default,
            "runtime_managed": self.runtime_managed,
            "readonly": self.readonly,
            "listed_in_marketplace": True,
        }
        if not available_for_auth:
            payload["unavailable_reason"] = "Sign in to Cairnly to enable this MCP server."
        return payload

    def build_headers(
        self,
        *,
        authenticated_cairnly_user: Mapping[str, Any] | None,
    ) -> dict[str, str] | None:
        """Static per-user transport headers for this server (None when none apply)."""
        if self.send_authenticated_user_headers:
            return authenticated_cairnly_user_headers_from_user(authenticated_cairnly_user)
        return None

    def build_server(
        self,
        *,
        headers: dict[str, str] | None = None,
        url: str | None = None,
        process_tool_call: Any | None = None,
        auth: httpx2.Auth | None = None,
    ) -> Any:
        """Construct a fresh ``MCPToolset`` with ``headers`` baked in.

        ``auth`` adds per-request credentials (e.g. :class:`CairnlyBearerAuth`):
        FastMCP hands it to every session's client, so a rotated token reaches
        the live transport without rebuilding it.

        The headers ride on the FastMCP transport, which hands them to a fresh
        client per session on the process transport (``network/http.py``) —
        corporate trust, proxy routing, and the pool the connectivity loop
        resets — instead of the certifi-only client FastMCP would build. The
        toolset's tool names are unprefixed; see :meth:`for_agent`.
        """
        from fastmcp.client.transports import StreamableHttpTransport
        from local_runtime.mcp.http_client import runtime_mcp_http_client_factory
        from local_runtime.mcp.toolset import runtime_mcp_toolset

        transport = StreamableHttpTransport(
            url or self.url,
            headers=headers,
            auth=auth,
            httpx_client_factory=runtime_mcp_http_client_factory(
                timeout=httpx2.Timeout(self.timeout, read=MCP_HTTP_READ_TIMEOUT_SECONDS)
            ),
        )
        return runtime_mcp_toolset(
            transport,
            id=self.server_id,
            init_timeout=self.timeout,
            read_timeout=MCP_HTTP_READ_TIMEOUT_SECONDS,
            max_retries=1,
            process_tool_call=process_tool_call,
        )

    def for_agent(self, toolset: Any) -> Any:
        """The agent-facing view of a toolset built here: tool names carry this
        server's ``tool_prefix`` (joined with ``_``, as pydantic-ai always has)."""
        return toolset.prefixed(self.tool_prefix) if self.tool_prefix else toolset

    def build_toolset(
        self,
        *,
        authenticated_cairnly_user: Mapping[str, Any] | None,
        disabled_server_ids: set[str] | None = None,
        enabled_server_ids: set[str] | None = None,
        cairnly_bearer_auth: httpx2.Auth | None = None,
    ) -> Any | None:
        """Construct this server's transport for one user.

        ``cairnly_bearer_auth`` (a :class:`CairnlyBearerAuth`) makes a remote-gateway
        MR Hub transport resolve its bearer per request; without it the token
        captured in ``authenticated_cairnly_user`` is baked into static headers
        (sync callers).
        """
        authenticated_cairnly_user_id = authenticated_cairnly_user_id_from_user(authenticated_cairnly_user)
        if not self.is_enabled(
            authenticated_cairnly_user_id=authenticated_cairnly_user_id,
            disabled_server_ids=disabled_server_ids,
            enabled_server_ids=enabled_server_ids,
        ):
            return None
        headers = self.build_headers(authenticated_cairnly_user=authenticated_cairnly_user)

        if self.server_id != MR_HUB_SERVER_ID:
            return self.build_server(headers=headers)

        # MR Hub resolves its URL at build time (local stack vs gateway) and,
        # when reached through a remote gateway, needs the caller's Cairnly access
        # token. Whether the gateway can serve the session is found out by
        # connecting: the defaults pool connects before handing the toolset to
        # an agent, and omits it when that fails (DefaultsPoolManager.acquire).
        url = resolve_mr_hub_mcp_url(self.url)
        if _uses_remote_gateway(url):
            access_token = cairnly_access_token_from_user(authenticated_cairnly_user)
            if not access_token:
                logger.warning(
                    "mr_hub_mcp_access_token_missing",
                    server_id=self.server_id,
                    url=url,
                    user_id=authenticated_cairnly_user_id,
                )
                return None
            if cairnly_bearer_auth is None:
                headers = {**(headers or {}), "Authorization": f"Bearer {access_token}"}
        else:
            # Local stack: no bearer, so nothing to resolve per request.
            cairnly_bearer_auth = None

        # On-device tokens — never sent to Mongo; injected on every MCP call.
        try:
            from local_runtime.mr_hub.gitlab_pat_store import (
                GITLAB_TOKEN_HEADER,
                GITLAB_URL_HEADER,
                get_gitlab_pat_store,
                resolve_gitlab_url,
            )
            from local_runtime.mr_hub.harness_pat_store import (
                HARNESS_TOKEN_HEADER,
                get_harness_pat_store,
            )

            gitlab_token = get_gitlab_pat_store().get_token()
            if gitlab_token:
                headers = dict(headers or {})
                headers[GITLAB_TOKEN_HEADER] = gitlab_token
                # The instance that token belongs to. The REST proxy has sent
                # this since #247/#259; the agent's MCP tools did not, so the
                # tab could list MRs from the connected GitLab while the agent
                # reviewing them queried a different one.
                gitlab_url = resolve_gitlab_url()
                if gitlab_url:
                    headers[GITLAB_URL_HEADER] = gitlab_url.rstrip("/")
            harness_token = get_harness_pat_store().get_token()
            if harness_token:
                headers = dict(headers or {})
                headers[HARNESS_TOKEN_HEADER] = harness_token
        except Exception as exc:  # optional local store
            logger.warning("mr_hub_local_pat_inject_failed", error=str(exc))

        return self.build_server(
            headers=headers,
            auth=cairnly_bearer_auth,
            url=url,
            process_tool_call=(
                create_harness_mcp_process_tool_call()
                if self.send_authenticated_user_headers
                else None
            ),
        )


class CairnlyAccessTokenFetcher(Protocol):
    """Resolve the current Cairnly access token, only for the expected user."""

    def __call__(self, user_id: str | None, *, force: bool = False) -> Awaitable[str | None]: ...


class CairnlyBearerAuth(httpx2.Auth):
    """Inject the current Cairnly access token as ``Authorization: Bearer`` on each
    request instead of baking it into the transport.

    A pooled transport outlives any one token, and a built agent can outlive
    many; baking the bearer in made the idle rebuild the only thing that ever
    refreshed it. Scoped to the user the transport was built for: after an
    account switch it sends nothing rather than the next user's token. On a
    401, re-read the stored session once and retry if the token changed
    (another path may have rotated it).
    """

    def __init__(self, *, user_id: str | None, fetch_token: CairnlyAccessTokenFetcher) -> None:
        self._user_id = user_id
        self._fetch_token = fetch_token

    async def async_auth_flow(
        self, request: httpx2.Request
    ) -> AsyncGenerator[httpx2.Request, httpx2.Response]:
        token = await self._fetch_token(self._user_id)
        if token:
            request.headers["Authorization"] = f"Bearer {token}"
        else:
            logger.debug("cairnly_bearer_unavailable", user=(self._user_id or "")[:8])
        response = yield request
        if response.status_code != 401 or not token:
            return
        fresh = await self._fetch_token(self._user_id, force=True)
        if fresh and fresh != token:
            request.headers["Authorization"] = f"Bearer {fresh}"
            yield request


RUNTIME_DEFAULT_MCP_SERVERS: tuple[RuntimeDefaultMCPServer, ...] = (
    RuntimeDefaultMCPServer(
        server_id=MR_HUB_SERVER_ID,
        display_name="MR Hub",
        description=(
            "GitLab merge request list/diff/comment tools — list_merge_requests, "
            "get_merge_request, get_merge_request_changes, "
            "get_merge_request_discussions, post_merge_request_comment."
        ),
        url=MR_HUB_MCP_URL,
        # pydantic-ai joins prefix and name with "_": the tools are
        # `mr_hub__<tool>`, the names the desktop's MR Hub prompts use.
        tool_prefix="mr_hub_",
        category="code",
        tags=("gitlab", "mr", "code-review"),
        author="Cairnly",
        readonly=False,
        enabled_by_default=False,
        send_authenticated_user_headers=True,
    ),
)


def _normalized_header_value(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    normalized = value.strip()
    return normalized or None


def _base64_header_value(value: Any) -> str | None:
    normalized = _normalized_header_value(value)
    if not normalized:
        return None
    return base64.b64encode(normalized.encode("utf-8")).decode("ascii")


def authenticated_cairnly_user_id_from_user(user: Mapping[str, Any] | None) -> str | None:
    if not isinstance(user, Mapping):
        return None
    return _normalized_header_value(user.get("id"))


def cairnly_access_token_from_user(user: Mapping[str, Any] | None) -> str | None:
    if not isinstance(user, Mapping):
        return None
    return _normalized_header_value(user.get("_cairnly_access_token"))


def create_harness_mcp_process_tool_call() -> Any:
    """Forward HarnessDeps identity fields into MCP tool ``_meta``.

    MR Hub resolves the calling user from ``_meta`` (its tools are per-user
    GitLab calls), so the identity has to travel with the tool call itself and
    not only in the transport headers.
    """

    async def process_tool_call(
        ctx: Any,
        call_tool: Any,
        name: str,
        tool_args: dict[str, Any],
    ) -> Any:
        deps = getattr(ctx, "deps", None)
        if deps is not None:
            metadata = {
                "chat_id": getattr(deps, "chat_id", None),
                "user_id": getattr(deps, "user_id", None),
                "authenticated_user_id": getattr(deps, "user_id", None),
                "user_email": getattr(deps, "user_email", None),
                "message_id": getattr(deps, "message_id", None),
            }
            metadata = {key: value for key, value in metadata.items() if value}
            if metadata:
                return await call_tool(name, tool_args, metadata=metadata)
        return await call_tool(name, tool_args)

    return process_tool_call


def authenticated_cairnly_user_headers_from_user(
    user: Mapping[str, Any] | None,
) -> dict[str, str] | None:
    user_id = authenticated_cairnly_user_id_from_user(user)
    if not user_id or not isinstance(user, Mapping):
        return None

    headers = {"X-User-Id": user_id}
    email = _base64_header_value(user.get("email"))
    if email:
        headers["X-User-Email-Base64"] = email
    name = (
        _normalized_header_value(user.get("name"))
        or _normalized_header_value(user.get("display_name"))
        or _normalized_header_value(user.get("username"))
    )
    encoded_name = _base64_header_value(name)
    if encoded_name:
        headers["X-User-Name-Base64"] = encoded_name
    return headers


def _authenticated_cairnly_user_id(
    *,
    authenticated_cairnly_user: Mapping[str, Any] | None = None,
    authenticated_cairnly_user_id: str | None = None,
) -> str | None:
    return authenticated_cairnly_user_id or authenticated_cairnly_user_id_from_user(authenticated_cairnly_user)


def runtime_default_mcp_metadata(
    *,
    authenticated_cairnly_user: Mapping[str, Any] | None = None,
    authenticated_cairnly_user_id: str | None = None,
    disabled_server_ids: set[str] | None = None,
) -> list[dict[str, Any]]:
    user_id = _authenticated_cairnly_user_id(
        authenticated_cairnly_user=authenticated_cairnly_user,
        authenticated_cairnly_user_id=authenticated_cairnly_user_id,
    )
    return [
        server.metadata(
            authenticated_cairnly_user_id=user_id,
            disabled_server_ids=disabled_server_ids,
        )
        for server in RUNTIME_DEFAULT_MCP_SERVERS
    ]


def enabled_runtime_default_mcp_metadata(
    *,
    authenticated_cairnly_user: Mapping[str, Any] | None = None,
    authenticated_cairnly_user_id: str | None = None,
    disabled_server_ids: set[str] | None = None,
) -> list[dict[str, Any]]:
    return [
        item
        for item in runtime_default_mcp_metadata(
            authenticated_cairnly_user=authenticated_cairnly_user,
            authenticated_cairnly_user_id=authenticated_cairnly_user_id,
            disabled_server_ids=disabled_server_ids,
        )
        if item.get("enabled") is True
    ]


def build_runtime_default_mcp_capabilities(
    *,
    authenticated_cairnly_user: Mapping[str, Any] | None,
    disabled_server_ids: set[str] | None = None,
    enabled_server_ids: set[str] | None = None,
) -> list[tuple[str, Any, str | None]]:
    """Yield ``(server_id, toolset, instructions)`` for each enabled default.

    ``instructions`` is the server's prompt guidance (or ``None``); it is only
    returned for servers whose toolset actually builds, so tool-routing nudges
    never enter the system prompt when the tool isn't available.
    """
    out: list[tuple[str, Any, str | None]] = []
    for server in RUNTIME_DEFAULT_MCP_SERVERS:
        toolset = server.build_toolset(
            authenticated_cairnly_user=authenticated_cairnly_user,
            disabled_server_ids=disabled_server_ids,
            enabled_server_ids=enabled_server_ids,
        )
        if toolset is not None:
            out.append((server.server_id, server.for_agent(toolset), server.instructions))
    return out
