"""Send only the messages added since a recent request to the Cairnly gateway.

Each step of a turn re-sends the whole transcript. When the gateway advertises
``request_delta``, a large chat-completion body is sent as an envelope against
a body the gateway confirmed it stored (``cairnly_sdk.request_delta``). Only digests
of recent bodies are kept here, never the bodies themselves. A base the gateway
no longer has costs one more request: the full body, compressed as before.

A gateway with cache ``v2`` keeps every large body as its conversation's base
without being asked, so each request builds on its own conversation's latest
confirmed body. With ``v1`` (a proxy from before), every large full body asks
to become a base, even before support is known, so a gap in learned support
costs one full upload rather than two, and an envelope builds on whichever
recent base saves the most.
"""

from __future__ import annotations

import asyncio
import hashlib
import time
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import httpx2
import structlog
from cairnly_sdk.request_delta import (
    DELTA_BASE_HEADER,
    DELTA_BASE_MISSING,
    DELTA_CACHE_HEADER,
    DELTA_CACHE_VERSION,
    DELTA_CONVERSATION_HEADER,
    DELTA_HEADER,
    DELTA_INVALID,
    DELTA_MIN_BODY_BYTES,
    DELTA_STORE,
    DELTA_VERSION,
    BodyShape,
    conversation_slot,
    describe_body,
    encode_delta,
    plan_delta,
)

if TYPE_CHECKING:
    from local_runtime.llm.retry_transport import LlmRequestAttemptBudget

logger = structlog.get_logger(__name__)

# v1: bases kept here, also bounded by the gateway's advertised per-user count.
DELTA_MAX_BASES = 8
# v2: conversations whose latest base is kept here (chats, subagents, side calls).
DELTA_MAX_CONVERSATIONS = 64
# Treat a base as expired a little before the gateway's sliding TTL does.
DELTA_EXPIRY_MARGIN_SECONDS = 30.0
# After the gateway rejects a well-formed delta, send full bodies for a while.
DELTA_SUSPEND_SECONDS = 300.0


def delta_conversation_id(chat_id: str) -> str:
    """The ``X-Cairnly-Conversation`` value for a chat: opaque, stable per chat."""
    return hashlib.sha256(chat_id.encode()).hexdigest()[:32]


def _describe_request(
    body: bytes, conversation: str | None,
) -> tuple[BodyShape, dict[str, Any], str | None, str | None] | None:
    """Describe the body and name its conversation on the hashing worker.

    The name is the request's ``X-Cairnly-Conversation`` (a chat's own requests),
    else one derived from the first non-system message (subagents, side
    calls). Under cache v2 it is always sent, so the gateway never parses a
    body to find the conversation; both sides key the slot by that name.
    """
    described = describe_body(body)
    if described is None:
        return None
    shape, value = described
    if conversation and conversation.strip():
        name = conversation.strip()
    else:
        name = conversation_slot(value["messages"])
    return shape, value, name, conversation_slot(None, name) if name else None


class GatewayDeltaPolicy:
    """Support learned from catalog or completion responses.

    Learned support lasts the gateway's advertised TTL, like the bases it
    describes. Each turn starts with a catalog refresh, but a request after a
    long tool run, approval or background wait inside a turn has none before
    it. Without support, full bodies still ask to be kept: a gateway without
    deltas ignores the header, and one with them confirms the base and
    advertises support in the same response. Only the gateway answering
    ``disabled``, a suspension, or ``enabled`` (the same Settings > Advanced
    switch as compression) stops that.
    """

    def __init__(self, *, enabled: bool = True, clock: Callable[[], float] = time.monotonic) -> None:
        self.enabled = enabled
        self._clock = clock
        self._limits: tuple[int, int] | None = None
        self._expires_at = 0.0
        self._declined = False
        self._per_conversation = False
        self._suspended_until = 0.0

    def update(self, payload: object) -> None:
        self._limits = None
        self._expires_at = 0.0
        self._declined = False
        self._per_conversation = False
        capabilities = payload.get("cairnly_capabilities") if isinstance(payload, dict) else None
        capability = capabilities.get("request_delta") if isinstance(capabilities, dict) else None
        if not isinstance(capability, dict) or capability.get("version") != 1:
            return
        ttl = capability.get("ttl_seconds")
        bases = capability.get("max_bases")
        if type(ttl) is not int or type(bases) is not int or min(ttl, bases) <= 0:
            return
        self._limits = (ttl, min(bases, DELTA_MAX_BASES))
        # No base confirmed before now outlives this.
        self._expires_at = self._clock() + ttl
        self._per_conversation = capability.get("cache") == DELTA_CACHE_VERSION

    def update_from_header(self, value: str | None, cache: str | None = None) -> None:
        """Learn from a response's v1 capability header and its cache header."""
        self.update(None)
        version, *fields = (value or "").split(";")
        version = version.strip().lower()
        if version == "disabled" and not fields:
            self._declined = True
            return
        if version != DELTA_VERSION:
            return
        limits: dict[str, int | str] = {}
        try:
            for field in fields:
                key, separator, amount = field.strip().partition("=")
                key = key.strip()
                if not separator or key not in {"ttl_seconds", "max_bases"} or key in limits:
                    return
                limits[key] = int(amount.strip())
        except ValueError:
            return
        if cache is not None:
            limits["cache"] = cache.strip().lower()
        self.update({"cairnly_capabilities": {"request_delta": {"version": 1, **limits}}})

    def suspend(self) -> None:
        self._suspended_until = self._clock() + DELTA_SUSPEND_SECONDS

    def keeps_bases(self) -> bool:
        """Whether large full bodies ask the gateway to keep them."""
        return self.enabled and not self._declined and self._clock() >= self._suspended_until

    def limits(self) -> tuple[int, int] | None:
        """(server TTL seconds, bases to keep) while deltas may be sent."""
        now = self._clock()
        if not self.enabled or now >= self._expires_at or now < self._suspended_until:
            return None
        return self._limits

    def per_conversation(self) -> bool:
        """The gateway keeps each conversation's latest body without being asked."""
        return self._per_conversation and self.limits() is not None


@dataclass(slots=True)
class _Base:
    shape: BodyShape
    # Zero until a 2xx response confirmed the gateway stored this body.
    usable_until: float = 0.0


class GatewayDeltaTransport(httpx2.AsyncBaseTransport):
    """Prepare once outside retries; resend the full body once on a lost base."""

    def __init__(
        self,
        wrapped: httpx2.AsyncBaseTransport,
        *,
        gateway_url: str,
        policy: GatewayDeltaPolicy,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._wrapped = wrapped
        self._endpoint = httpx2.URL(gateway_url.rstrip("/") + "/llm/v1/chat/completions")
        self._policy = policy
        self._clock = clock
        # v1: recent bodies, oldest first, as the gateway saved and evicts them.
        self._bases: OrderedDict[str, _Base] = OrderedDict()
        # v2: each conversation slot's latest confirmed body.
        self._conversations: OrderedDict[str, _Base] = OrderedDict()

    def _matching(self, request: httpx2.Request) -> bool:
        return (
            request.method == "POST"
            and request.url.copy_with(query=None, fragment=None) == self._endpoint
        )

    @staticmethod
    def _eligible_body(request: httpx2.Request) -> bytes | None:
        if (
            request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
            != "application/json"
            or "content-encoding" in request.headers
            or DELTA_HEADER in request.headers
        ):
            return None
        try:
            body = request.content
        except httpx2.RequestNotRead:
            # Never consume arbitrary streaming bodies to discover their size.
            return None
        return body if len(body) >= DELTA_MIN_BODY_BYTES else None

    @staticmethod
    def _budget() -> LlmRequestAttemptBudget | None:
        # Imported here: the llm package imports this module while it loads.
        from local_runtime.llm.retry_transport import current_llm_attempt_budget

        return current_llm_attempt_budget()

    @classmethod
    def _budget_allows_resend(cls) -> bool:
        """An envelope needs a spare attempt for a full-body resend."""
        from local_runtime.llm.retry_transport import LLM_HTTP_MAX_ATTEMPTS

        budget = cls._budget()
        return budget is None or (
            budget.replay_safe and budget.attempts + budget.held_back < LLM_HTTP_MAX_ATTEMPTS - 1
        )

    async def _send_envelope(self, request: httpx2.Request) -> httpx2.Response | None:
        """Send the envelope with the budget's last attempt held back.

        Returns None when its retries ran out on transient failures, so the
        held attempt goes to the full body: five tries in all, as without deltas.
        """
        budget = self._budget()
        if budget is None:
            return await self._send(request)
        budget.held_back += 1
        try:
            return await self._send(request)
        except (httpx2.HTTPStatusError, httpx2.TransportError):
            if budget.spent:
                raise
            return None
        finally:
            budget.held_back -= 1

    @staticmethod
    def _unsupported(response: httpx2.Response) -> bool:
        """A replica from before deltas rejects the envelope as an invalid request.

        Every completion response from a replica with delta support carries the
        capability header, even errors, so its absence identifies an old one.
        """
        return response.status_code in {400, 422} and DELTA_HEADER not in response.headers

    def _best_base(self, shape: BodyShape) -> _Base | None:
        now = self._clock()
        best, best_saved = None, 0
        for base in self._bases.values():
            if base.usable_until <= now:
                continue
            _, saved = plan_delta(shape, base.shape)
            if saved > best_saved:
                best, best_saved = base, saved
        return best

    def _remember(self, shape: BodyShape, keep: int) -> None:
        if shape.sha256 not in self._bases:
            self._bases[shape.sha256] = _Base(shape)
        self._bases.move_to_end(shape.sha256)
        self._trim(keep)

    def _trim(self, keep: int) -> None:
        # Oldest first, in the order the gateway saved them and evicts them.
        while len(self._bases) > keep:
            self._bases.popitem(last=False)

    def _conversation_base(self, slot: str | None) -> _Base | None:
        base = self._conversations.get(slot) if slot is not None else None
        return base if base is not None and base.usable_until > self._clock() else None

    def _forget(self, base: _Base) -> None:
        # A late miss can refer to an older object whose digest was trimmed
        # and then re-confirmed by another conversation while it was in flight.
        if self._bases.get(base.shape.sha256) is base:
            del self._bases[base.shape.sha256]
        for slot, kept in list(self._conversations.items()):
            if kept is base:
                del self._conversations[slot]

    def _forget_unconfirmed(self, sha256: str) -> None:
        entry = self._bases.get(sha256)
        if entry is not None and entry.usable_until == 0.0:
            del self._bases[sha256]

    def _confirm(
        self, response: httpx2.Response, shape: BodyShape, slot: str | None, base: _Base | None
    ) -> None:
        limits = self._policy.limits()
        sha256 = shape.sha256
        if not 200 <= response.status_code < 300 or limits is None:
            self._forget_unconfirmed(sha256)
            return
        usable_until = self._clock() + limits[0] - DELTA_EXPIRY_MARGIN_SECONDS
        if base is not None:
            # Reading a base slides its gateway TTL.
            base.usable_until = usable_until
        if response.headers.get(DELTA_BASE_HEADER) == sha256:
            # Unregistered when sent to a v2 gateway, which keeps it unasked;
            # registered now, so a v1 replica later in a rollout can use it too.
            # A confirmation is a new generation even for an existing digest:
            # an earlier in-flight miss must not discard this later success.
            entry = _Base(shape, usable_until)
            self._bases[sha256] = entry
            if slot is not None:
                self._conversations[slot] = entry
                self._conversations.move_to_end(slot)
                while len(self._conversations) > DELTA_MAX_CONVERSATIONS:
                    self._conversations.popitem(last=False)
        else:
            self._forget_unconfirmed(sha256)
        # Sent before the gateway's count was known: keep no more than it does.
        self._trim(limits[1])

    @staticmethod
    def _with_body(request: httpx2.Request, body: bytes, mode: str) -> httpx2.Request:
        headers = request.headers.copy()
        headers.pop("content-length", None)
        headers.pop("transfer-encoding", None)
        headers[DELTA_HEADER] = mode
        return httpx2.Request(
            request.method,
            request.url,
            headers=headers,
            content=body,
            extensions=request.extensions,
        )

    def _learn(self, response: httpx2.Response) -> None:
        self._policy.update_from_header(
            response.headers.get(DELTA_HEADER), response.headers.get(DELTA_CACHE_HEADER)
        )

    async def _send(self, request: httpx2.Request) -> httpx2.Response:
        try:
            response = await self._wrapped.handle_async_request(request)
        except httpx2.HTTPStatusError as error:
            self._learn(error.response)
            raise
        self._learn(response)
        return response

    async def handle_async_request(self, request: httpx2.Request) -> httpx2.Response:
        if not self._matching(request):
            return await self._wrapped.handle_async_request(request)
        body = self._eligible_body(request)
        if body is None or not self._policy.keeps_bases():
            return await self._send(request)
        try:
            described = await asyncio.to_thread(
                _describe_request, body, request.headers.get(DELTA_CONVERSATION_HEADER),
            )
        except Exception:
            described = None
        if described is None:
            return await self._send(request)
        shape, value, conversation, slot = described
        # An envelope needs learned support and a spare attempt for the full
        # resend. A v2 gateway keeps every large body; a v1 one (or one not
        # heard from yet) keeps those that ask.
        limits = self._policy.limits()
        per_conversation = self._policy.per_conversation()
        # Declare the selection policy of this request, not just what this
        # Runtime supports. An old catalog/replica can select a legacy base
        # outside a v2 slot's shorter window during a rolling deployment.
        if per_conversation:
            request.headers[DELTA_CACHE_HEADER] = DELTA_CACHE_VERSION
            if conversation:
                request.headers[DELTA_CONVERSATION_HEADER] = conversation
        else:
            request.headers.pop(DELTA_CACHE_HEADER, None)
        if limits is None or not self._budget_allows_resend():
            base = None
        elif per_conversation:
            base = self._conversation_base(slot)
        else:
            base = self._best_base(shape)
        if per_conversation:
            full = request
        else:
            self._remember(shape, DELTA_MAX_BASES if limits is None else limits[1])
            full = self._with_body(request, body, DELTA_STORE)
        envelope = None
        if base is not None:
            envelope = await asyncio.to_thread(encode_delta, value, shape, base.shape)
            if len(envelope) * 2 > len(body):
                base, envelope = None, None
        try:
            if base is None or envelope is None:
                response = await self._send(full)
            else:
                response = await self._send_envelope(self._with_body(request, envelope, DELTA_VERSION))
                error_type = response.headers.get("x-cairnly-error-type") if response else None
                if response is None:
                    logger.info("gateway_request_delta_retrying_full_body", reason="envelope_retries_exhausted")
                    base = None
                    response = await self._send(full)
                elif response.status_code == 409 and error_type in {DELTA_BASE_MISSING, DELTA_INVALID}:
                    await response.aclose()
                    self._forget(base)
                    if error_type == DELTA_INVALID:
                        logger.warning("gateway_request_delta_rejected")
                        self._bases.clear()
                        self._conversations.clear()
                        self._policy.suspend()
                    logger.info("gateway_request_delta_retrying_full_body", reason=error_type)
                    base = None
                    response = await self._send(full)
                elif self._unsupported(response):
                    # Mixed rollout: _send already dropped the learned support.
                    await response.aclose()
                    logger.info("gateway_request_delta_unsupported_replica")
                    logger.info("gateway_request_delta_retrying_full_body", reason="unsupported_replica")
                    base = None
                    response = await self._send(full)
        except BaseException:
            self._forget_unconfirmed(shape.sha256)
            raise
        self._confirm(response, shape, slot, base)
        return response

    async def aclose(self) -> None:
        await self._wrapped.aclose()
