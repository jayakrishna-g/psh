"""Share a chat to the web client as a read-only transcript.

The runtime owns both halves of a share: the chat's UI history and the user's
opaque session. :func:`build_share_transcript` renders the history as a
``cairnly.chat-share/v1`` JSONL document and :class:`WebClientShareClient` uploads
it to the web-client BFF, which stores it in OSS and serves it at
``/share/<id>`` to any signed-in Cairnly user with the link.

Only what the user sees in the transcript is shared: messages, reasoning, tool
calls and their results. Model-facing context (system prompts, workspace
instructions, memory, personalization) never enters the UI history, and
Scratchpad references and local image paths are dropped because a browser
cannot resolve them.
"""

from __future__ import annotations

import gzip
import json
from datetime import UTC, datetime
from typing import Any

import httpx2
import structlog
from cairnly_sdk.chat import Chat
from cairnly_sdk.chat.content_parts import normalize_content_parts

from local_runtime.auth.facade import AuthFacade
from local_runtime.composer import normalize_composer_preferences
from local_runtime.network.http import make_http_client
from local_runtime.schemas.chat import ChatMessageRecord, ChatShare

logger = structlog.get_logger(__name__)

SHARE_SCHEMA = "cairnly.chat-share/v1"

_SHARED_PART_TYPES = frozenset({"text", "reasoning", "tool-call", "tool-result", "image"})
# Record metadata is mostly request ids; only these keys feed the transcript's
# own rendering (compaction summaries, model switches, plan names).
_SHARED_METADATA_KEYS = frozenset({"kind", "summary", "from_model", "to_model", "slug", "name"})
_REMOTE_IMAGE_PREFIXES = ("https://", "http://", "data:image/")

_UPLOAD_TIMEOUT = httpx2.Timeout(15.0, read=60.0, write=60.0)
_LOOKUP_TIMEOUT = httpx2.Timeout(10.0, read=15.0)


class ChatShareError(Exception):
    """A share request failed; carries the status and code the route returns."""

    def __init__(self, *, status_code: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


def ensure_shareable(
    chat: Chat, *, code_prefix: str = "chat_share", subject: str = "Incognito chats"
) -> None:
    """Refuse chats whose privacy promise a hosted copy would break.

    Incognito chats promise that prompts and responses never pass through Cairnly
    servers, so neither they nor anything they produced can be uploaded to the
    web client.
    """

    if normalize_composer_preferences(chat.metadata.get("composer_preferences")).incognito:
        raise ChatShareError(
            status_code=403,
            code=f"{code_prefix}_incognito",
            message=f"{subject} can't be shared: their prompts and responses never pass through Cairnly servers.",
        )


def build_share_transcript(
    *,
    chat_id: str,
    title: str | None,
    records: list[ChatMessageRecord],
    exported_at: datetime | None = None,
) -> bytes:
    """Render a chat's UI records as a ``cairnly.chat-share/v1`` JSONL document."""

    lines = [_share_record(record) for record in records if _is_shareable(record)]
    if not lines:
        raise ChatShareError(
            status_code=422,
            code="chat_share_empty",
            message="This chat has no messages to share yet.",
        )
    header = {
        "type": "header",
        "schema": SHARE_SCHEMA,
        "title": (title or "").strip() or "Untitled chat",
        "chat_id": chat_id,
        "client": "desktop",
        "exported_at": (exported_at or datetime.now(UTC)).isoformat(),
        "message_count": len(lines),
    }
    return "".join(
        json.dumps(line, ensure_ascii=False, default=str) + "\n" for line in (header, *lines)
    ).encode()


def _is_shareable(record: ChatMessageRecord) -> bool:
    if record.role == "system":
        return record.metadata.get("kind") == "compaction"
    return record.role in {"user", "assistant", "status", "plan"}


def _share_record(record: ChatMessageRecord) -> dict[str, Any]:
    return {
        "type": "message",
        "message_id": record.message_id,
        "role": record.role,
        "content": record.content,
        "content_parts": _shared_parts(record.content_parts),
        "model_name": record.model_name,
        "metadata": {
            key: value for key, value in record.metadata.items() if key in _SHARED_METADATA_KEYS
        },
        "created_at": record.created_at.isoformat() if record.created_at else None,
    }


def _shared_parts(parts: list[dict[str, Any]] | None) -> list[dict[str, Any]] | None:
    if not parts:
        return None
    shared: list[dict[str, Any]] = []
    for part in normalize_content_parts(parts):
        if part.get("type") not in _SHARED_PART_TYPES:
            continue
        if part["type"] == "image" and not str(part.get("url", "")).startswith(
            _REMOTE_IMAGE_PREFIXES
        ):
            continue
        shared.append(part)
    return shared or None


class ShareServiceClient:
    """Calls one of the web-client BFF's share resources with the user's session.

    Shared by chat shares (``/api/chat-shares``) and artifact shares
    (``/api/artifact-shares``): both upload a gzipped body, look a share up by
    its source, and delete by share id. ``code_prefix`` namespaces the typed
    errors (``chat_share_unreachable``, ``artifact_share_too_large``, ...).
    """

    def __init__(
        self, *, web_client_url: str | None, auth: AuthFacade, resource: str, code_prefix: str
    ) -> None:
        self._base_url = (web_client_url or "").rstrip("/")
        self._auth = auth
        self._path = f"/api/{resource}"
        self._code_prefix = code_prefix

    async def publish_body(
        self,
        body: bytes,
        *,
        content_type: str,
        compress: bool = True,
        params: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        """Upload ``body``, gzipped unless it is compressed already (a zip)."""
        response = await self._request(
            "POST",
            self._path,
            params=params,
            content=gzip.compress(body, compresslevel=6) if compress else body,
            headers=(
                {"Content-Type": content_type, "Content-Encoding": "gzip"}
                if compress
                else {"Content-Type": content_type}
            ),
            timeout=_UPLOAD_TIMEOUT,
        )
        return self._json(response)

    async def find_view(self, params: dict[str, str]) -> dict[str, Any] | None:
        response = await self._request("GET", self._path, params=params, timeout=_LOOKUP_TIMEOUT)
        body = self._json(response)
        share = body.get("share") if isinstance(body, dict) else None
        return share if isinstance(share, dict) else None

    async def delete(self, share_id: str) -> None:
        await self._request(
            "DELETE", f"{self._path}/{share_id}", timeout=_LOOKUP_TIMEOUT, missing_ok=True
        )

    async def request_json(
        self,
        method: str,
        subpath: str = "",
        *,
        params: dict[str, Any] | None = None,
        json: Any = None,
    ) -> Any:
        """Any other call on the resource (``subpath`` is appended to it), as JSON."""
        response = await self._request(
            method, f"{self._path}{subpath}", params=params, json=json, timeout=_LOOKUP_TIMEOUT
        )
        return self._json(response)

    def link(self, view: dict[str, Any]) -> str:
        return f"{self._base_url}{view['path']}"

    def _json(self, response: httpx2.Response) -> Any:
        """The response body as JSON; anything else means the web client can't serve this
        (an older deployment answers unknown API paths with its HTML app)."""
        try:
            return response.json()
        except ValueError as exc:
            raise self._error(
                status_code=503,
                reason="unavailable",
                message="The Cairnly web service can't do this yet. Try again later.",
            ) from exc

    def _error(self, *, status_code: int, reason: str, message: str) -> ChatShareError:
        return ChatShareError(
            status_code=status_code, code=f"{self._code_prefix}_{reason}", message=message
        )

    async def _request(
        self,
        method: str,
        path: str,
        *,
        timeout: httpx2.Timeout,
        missing_ok: bool = False,
        **kwargs: Any,
    ) -> httpx2.Response:
        if not self._base_url:
            raise self._error(
                status_code=503,
                reason="unconfigured",
                message="Sharing isn't configured for this runtime.",
            )
        token = await self._auth.load_access_token()
        if not token:
            raise _session_expired()
        headers = {**kwargs.pop("headers", {}), "Authorization": f"Bearer {token}"}
        url = f"{self._base_url}{path}"
        try:
            async with make_http_client(timeout=timeout) as client:
                response = await client.request(method, url, headers=headers, **kwargs)
        except httpx2.TransportError as exc:
            logger.warning(
                "Share request could not reach the web client", method=method, error=str(exc)
            )
            raise self._error(
                status_code=503,
                reason="unreachable",
                message="Couldn't reach Cairnly on the web. Check your network connection and try again.",
            ) from exc

        if response.status_code == 404 and missing_ok:
            return response
        if response.status_code == 401:
            # Auth-service is authoritative: a 401 here only means the session
            # is gone if validating it again says so.
            if await self._auth.refresh_authenticated_user(force=True) is None:
                raise _session_expired()
        if response.status_code >= 400:
            raise self._upstream_error(response)
        return response

    def _upstream_error(self, response: httpx2.Response) -> ChatShareError:
        message = _error_message(response) or "Sharing failed. Try again in a moment."
        logger.warning("Share request failed", status_code=response.status_code, message=message)
        if response.status_code == 404:
            return self._error(status_code=404, reason="not_found", message=message)
        if response.status_code == 410:
            return self._error(status_code=410, reason="expired", message=message)
        if response.status_code == 413:
            return self._error(status_code=413, reason="too_large", message=message)
        if response.status_code in {503, 504}:
            return self._error(status_code=503, reason="unavailable", message=message)
        return self._error(status_code=502, reason="failed", message=message)


class WebClientShareClient(ShareServiceClient):
    """Chat shares: ``/api/chat-shares`` with a ``cairnly.chat-share/v1`` JSONL body."""

    def __init__(self, *, web_client_url: str | None, auth: AuthFacade) -> None:
        super().__init__(
            web_client_url=web_client_url,
            auth=auth,
            resource="chat-shares",
            code_prefix="chat_share",
        )

    async def publish(self, transcript: bytes) -> ChatShare:
        return self._share(await self.publish_body(transcript, content_type="application/x-ndjson"))

    async def find(self, chat_id: str) -> ChatShare | None:
        view = await self.find_view({"chat_id": chat_id})
        return self._share(view) if view is not None else None

    def _share(self, view: dict[str, Any]) -> ChatShare:
        return ChatShare(
            share_id=view["share_id"],
            url=self.link(view),
            title=view["title"],
            message_count=view["message_count"],
            created_at=view["created_at"],
            updated_at=view["updated_at"],
            expires_at=view.get("expires_at"),
            expired=bool(view.get("expired", False)),
        )


def _session_expired() -> ChatShareError:
    return ChatShareError(
        status_code=401, code="session_expired", message="Your Cairnly session expired. Sign in again."
    )


def _error_message(response: httpx2.Response) -> str | None:
    try:
        body = response.json()
    except ValueError:
        return None
    if not isinstance(body, dict):
        return None
    error = body.get("error")
    if isinstance(error, dict) and isinstance(error.get("message"), str):
        return error["message"]
    detail = body.get("detail")
    return detail if isinstance(detail, str) else None
