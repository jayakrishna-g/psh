"""Bounded retry policy for LLM provider HTTP requests."""

from __future__ import annotations

import asyncio
import contextvars
from collections.abc import Awaitable, Callable, Generator
from contextlib import contextmanager
from dataclasses import dataclass, field

import httpx2
import structlog
from pydantic_ai.retries import AsyncHTTPX2TenacityTransport, RetryConfig, wait_retry_after
from tenacity import RetryCallState, retry_if_exception, stop_after_attempt
from tenacity.wait import wait_exponential, wait_random_exponential
from cairnly_sdk.http_reuse import drain_on_close

from local_runtime.network.http import runtime_transport

logger = structlog.get_logger(__name__)

LLM_HTTP_MAX_ATTEMPTS = 5
LLM_HTTP_MAX_RETRY_WAIT_SECONDS = 8.0
#: The default schedule is ``wait_random_exponential(multiplier=0.5)``, which
#: draws from ``[0, 0.5 * 2**attempt]`` — so four retries can be spent in ~2
#: seconds. That is the right shape for a busy gateway, which may answer the
#: very next request, and the wrong shape for a host whose network is still
#: coming up: after a suspend, DNS fails (``getaddrinfo``) for tens of seconds
#: and every attempt lands inside that window. Connect failures therefore wait
#: on a rising floor, spending ~15s across the same attempt budget.
LLM_HTTP_CONNECT_MIN_WAIT_SECONDS = 1.0
# 500 deliberately absent: llm-proxy forwards a provider's InternalServerError
# as a real 500 now, but it also answers 500 for model_config_error (a bad
# catalog entry no retry can fix), and direct providers' 500s were never
# transport-retried either. Provider 500s get the once-per-turn retry instead.
RETRYABLE_LLM_STATUS_CODES = frozenset({408, 429, 502, 503, 504})

# Gateway error types no amount of retrying can clear, whatever status they
# arrive with — a budget cap answers 429 but will keep answering 429, a
# guardrail re-blocks the same text, and a bad catalog entry stays bad.
# Shared with the turn-level classifier in chat/agent.py.
NON_RETRYABLE_LLM_ERROR_TYPES = frozenset(
    {
        "budget_exceeded",
        "guardrail_blocked",
        "model_config_error",
        "identity_required",
        "model_access_denied",
        "model_access_revoked",
        "model_access_pending",
    }
)

# llm-proxy stamps the classified error type on error responses so this
# transport can rule out retry without reading the body (bodies may not be
# loaded yet when the retry decision is made).
LLM_ERROR_TYPE_HEADER = "x-cairnly-error-type"
# Temporary shared startup/stream-idle budget: llm-proxy starts heartbeats
# only after upstream response headers arrive, and direct providers may not
# emit heartbeats at all. Allow slow model startup until these phases have
# separate deadlines. httpx2 applies read per chunk, not to the whole turn;
# stalled established streams also take up to five minutes to time out.
LLM_STREAM_READ_TIMEOUT_SECONDS = 300.0
LLM_HTTP_TIMEOUT = httpx2.Timeout(
    connect=10.0,
    read=LLM_STREAM_READ_TIMEOUT_SECONDS,
    write=120.0,  # Allow large chat uploads over slow remote-host links.
    pool=30.0,
)

RetrySleep = Callable[[float], Awaitable[None]]


class LlmAttemptBudgetExhausted(RuntimeError):
    """No additional model request may be sent for this checkpoint."""


@dataclass
class LlmRequestAttemptBudget:
    """One shared send budget across transport and streamed-response retries."""

    attempts: int = 0
    replay_safe: bool = True
    prefer_model_fallback: bool = False
    # Its result is ignored: a waiter may report whether it waited.
    before_send: Callable[[httpx2.Request, int], Awaitable[object]] | None = None
    on_failure: Callable[[BaseException], None] | None = None
    # Attempts kept back for a fallback that must still be sendable (a full
    # body after a gateway delta envelope); retries cannot spend them.
    held_back: int = 0
    _lock: asyncio.Lock = field(default_factory=asyncio.Lock, repr=False)

    @property
    def spent(self) -> bool:
        """No attempt is left at all, held back or not."""
        return self.attempts >= LLM_HTTP_MAX_ATTEMPTS or (
            not self.replay_safe and self.attempts > 0
        )

    @property
    def exhausted(self) -> bool:
        return self.spent or self.attempts + self.held_back >= LLM_HTTP_MAX_ATTEMPTS

    async def reserve(self, request: httpx2.Request) -> None:
        async with self._lock:
            if self.exhausted:
                raise LlmAttemptBudgetExhausted("Model request exhausted its five attempts")
            next_attempt = self.attempts + 1
            if self.before_send is not None:
                await self.before_send(request, next_attempt)
            self.attempts = next_attempt


_current_attempt_budget: contextvars.ContextVar[LlmRequestAttemptBudget | None] = (
    contextvars.ContextVar("_current_llm_attempt_budget", default=None)
)


def current_llm_attempt_budget() -> LlmRequestAttemptBudget | None:
    return _current_attempt_budget.get()


@contextmanager
def bind_llm_attempt_budget(budget: LlmRequestAttemptBudget) -> Generator[None]:
    token = _current_attempt_budget.set(budget)
    try:
        yield
    finally:
        _current_attempt_budget.reset(token)


class _BudgetedTransport(httpx2.AsyncBaseTransport):
    def __init__(self, wrapped: httpx2.AsyncBaseTransport) -> None:
        self.wrapped = wrapped

    async def handle_async_request(self, request: httpx2.Request) -> httpx2.Response:
        budget = _current_attempt_budget.get()
        if budget is not None:
            await budget.reserve(request)
        try:
            return await self.wrapped.handle_async_request(request)
        except httpx2.TransportError as error:
            if budget is not None and budget.on_failure is not None:
                budget.on_failure(error)
            raise

    async def aclose(self) -> None:
        await self.wrapped.aclose()


@dataclass(frozen=True, slots=True)
class LlmHttpRetryEvent:
    """One provider retry that is about to wait before its next attempt."""

    retry_number: int
    max_retries: int
    wait_seconds: float
    reason: str


@dataclass(frozen=True, slots=True)
class LlmHttpRetryExhaustedEvent:
    """The final retryable provider attempt failed and exhausted the budget."""

    total_attempts: int
    max_retries: int
    reason: str


type LlmHttpRetryObserverEvent = LlmHttpRetryEvent | LlmHttpRetryExhaustedEvent
LlmHttpRetryObserver = Callable[[LlmHttpRetryObserverEvent], Awaitable[None]]
_current_retry_observer: contextvars.ContextVar[LlmHttpRetryObserver | None] = (
    contextvars.ContextVar("_current_llm_http_retry_observer", default=None)
)


@contextmanager
def observe_llm_http_retries(
    observer: LlmHttpRetryObserver, *, propagate: bool = False
) -> Generator[None]:
    """Scope retry notifications to the current async model request."""

    parent = _current_retry_observer.get()

    async def notify(event: LlmHttpRetryObserverEvent) -> None:
        await observer(event)
        if propagate and parent is not None:
            await parent(event)

    token = _current_retry_observer.set(notify)
    try:
        yield
    finally:
        _current_retry_observer.reset(token)


def is_retryable_llm_exception(exc: BaseException) -> bool:
    """Return whether a provider request can safely be retried at transport level."""

    budget = _current_attempt_budget.get()
    if (
        budget is not None
        and budget.prefer_model_fallback
        and isinstance(exc, httpx2.HTTPStatusError)
        and exc.response.status_code == 429
    ):
        return False
    return (budget is None or budget.replay_safe) and _is_transient_llm_exception(exc)


def _is_transient_llm_exception(exc: BaseException) -> bool:
    if isinstance(exc, httpx2.TransportError):
        return True
    return (
        isinstance(exc, httpx2.HTTPStatusError)
        and exc.response.status_code in RETRYABLE_LLM_STATUS_CODES
    )


def _is_connect_failure(exc: BaseException | None) -> bool:
    """Whether the request never reached the provider at all.

    ``ConnectError`` is what httpx raises for a refused socket *and* for a
    failed DNS lookup, which is the shape a not-yet-restored network takes.
    """
    return isinstance(exc, httpx2.ConnectError | httpx2.ConnectTimeout)


#: Jittered from zero — good for a contended gateway, where the next attempt
#: may well succeed immediately.
_DEFAULT_WAIT = wait_random_exponential(multiplier=0.5, max=LLM_HTTP_MAX_RETRY_WAIT_SECONDS)
#: Floored and monotonic — a network that is still coming up needs real time
#: to pass, and a near-zero wait just burns an attempt.
_CONNECT_WAIT = wait_exponential(
    multiplier=1.0,
    min=LLM_HTTP_CONNECT_MIN_WAIT_SECONDS,
    max=LLM_HTTP_MAX_RETRY_WAIT_SECONDS,
)


def _llm_fallback_wait(retry_state: RetryCallState) -> float:
    """Backoff for failures that carry no ``Retry-After`` to obey."""
    exc = retry_state.outcome.exception() if retry_state.outcome else None
    strategy = _CONNECT_WAIT if _is_connect_failure(exc) else _DEFAULT_WAIT
    return strategy(retry_state)


def _stop_llm_retries(state: RetryCallState) -> bool:
    budget = _current_attempt_budget.get()
    return stop_after_attempt(LLM_HTTP_MAX_ATTEMPTS)(state) or (
        budget is not None and budget.exhausted
    )


def _validate_llm_response(response: httpx2.Response) -> None:
    budget = _current_attempt_budget.get()
    if response.status_code == 429 and budget is not None and budget.prefer_model_fallback:
        # Let the SDK read the response and preserve its status/body. Raising here
        # makes OpenAI wrap the 429 as APIConnectionError before model fallback
        # can distinguish a rate limit from a transport outage.
        return
    if response.status_code not in RETRYABLE_LLM_STATUS_CODES:
        return
    if response.headers.get(LLM_ERROR_TYPE_HEADER) in NON_RETRYABLE_LLM_ERROR_TYPES:
        # e.g. budget_exceeded arrives as a 429, but waiting cannot refill a
        # spent budget. Let it pass through and fail the request normally.
        return
    response.raise_for_status()


def _retry_reason(exc: BaseException | None) -> str:
    if isinstance(exc, httpx2.HTTPStatusError):
        return f"http_{exc.response.status_code}"
    if exc is None:
        return "unknown"
    return exc.__class__.__name__


async def _notify_retry_observer(event: LlmHttpRetryObserverEvent) -> None:
    observer = _current_retry_observer.get()
    if observer is None:
        return
    try:
        await observer(event)
    except Exception:
        # UI/observability must never consume the provider retry budget.
        logger.exception("llm_http_retry_observer_failed")


async def _before_retry(retry_state: RetryCallState) -> None:
    exc = retry_state.outcome.exception() if retry_state.outcome else None
    wait_seconds = (
        float(retry_state.next_action.sleep) if retry_state.next_action is not None else 0.0
    )
    event = LlmHttpRetryEvent(
        retry_number=(
            budget.attempts
            if (budget := _current_attempt_budget.get()) is not None
            else retry_state.attempt_number
        ),
        max_retries=LLM_HTTP_MAX_ATTEMPTS - 1,
        wait_seconds=wait_seconds,
        reason=_retry_reason(exc),
    )
    logger.warning(
        "llm_http_request_retry",
        attempt=retry_state.attempt_number,
        max_attempts=LLM_HTTP_MAX_ATTEMPTS,
        wait_seconds=round(wait_seconds, 3),
        reason=event.reason,
    )
    await _notify_retry_observer(event)


async def _after_retry_attempt(retry_state: RetryCallState) -> None:
    """Publish exhaustion only when the fifth failure is itself retryable."""

    budget = _current_attempt_budget.get()
    if not (
        # A held-back attempt is still coming, so this is not exhaustion yet.
        budget.spent
        if budget is not None
        else retry_state.attempt_number == LLM_HTTP_MAX_ATTEMPTS
    ):
        return
    exc = retry_state.outcome.exception() if retry_state.outcome else None
    if exc is None or not _is_transient_llm_exception(exc):
        return
    event = LlmHttpRetryExhaustedEvent(
        total_attempts=LLM_HTTP_MAX_ATTEMPTS,
        max_retries=LLM_HTTP_MAX_ATTEMPTS - 1,
        reason=_retry_reason(exc),
    )
    logger.warning(
        "llm_http_request_retries_exhausted",
        total_attempts=event.total_attempts,
        reason=event.reason,
    )
    await _notify_retry_observer(event)


async def _cap_connect_and_pool(request: httpx2.Request) -> None:
    """Keep a per-request scalar timeout from lengthening connect and pool.

    google-genai sends the timeout pydantic-ai pins on ``HttpOptions`` (this
    client's read timeout) as one number with every request, and one number
    sets every phase: a blackholed Gemini endpoint would get five minutes to
    connect instead of ``LLM_HTTP_TIMEOUT.connect``. The rule of pydantic-ai's
    own (private) ``ConnectPoolTimeoutCap``: a timeout whose phases differ was
    set phase by phase and stays as it is.
    """
    requested = request.extensions.get("timeout")
    if not requested:
        return
    phases = {requested.get(phase) for phase in ("connect", "read", "write", "pool")}
    if len(phases) > 1:
        return
    (scalar,) = phases

    def shorter(cap: float | None) -> float | None:
        return cap if scalar is None else scalar if cap is None else min(scalar, cap)

    request.extensions = {
        **request.extensions,
        "timeout": {
            **requested,
            "connect": shorter(LLM_HTTP_TIMEOUT.connect),
            "pool": shorter(LLM_HTTP_TIMEOUT.pool),
        },
    }


def make_llm_http_client(
    auth: httpx2.Auth | None = None,
    *,
    wrapped_transport: httpx2.AsyncBaseTransport | None = None,
    sleep: RetrySleep | None = None,
    follow_redirects: bool = True,
    transport_wrapper: Callable[[httpx2.AsyncBaseTransport], httpx2.AsyncBaseTransport] | None = None,
    attempt_wrapper: Callable[[httpx2.AsyncBaseTransport], httpx2.AsyncBaseTransport] | None = None,
) -> httpx2.AsyncClient:
    """Build the single retry-owning HTTP client used for model execution.

    Provider SDK retries must be disabled when this client is supplied. The
    transport retries only before an HTTP response is handed to the streaming
    model implementation, so it never replays a partially consumed stream.

    The retry layer wraps the process transport (``network/http.py``), which
    owns TLS trust, proxy routing and the shared connection pool — so LLM
    traffic rides the same sockets as everything else and is dropped with them
    when egress is reset. Passing ``verify=`` to ``httpx2.AsyncClient`` would be
    a silent no-op here, because httpx2 ignores it whenever an explicit
    ``transport=`` is given.

    ``transport_wrapper`` wraps the retry layer (it sees one call per
    request); ``attempt_wrapper`` wraps the process transport beneath it
    (one call per attempt).
    """

    config: RetryConfig = RetryConfig(
        retry=retry_if_exception(is_retryable_llm_exception),
        wait=wait_retry_after(
            fallback_strategy=_llm_fallback_wait,
            max_wait=LLM_HTTP_MAX_RETRY_WAIT_SECONDS,
        ),
        stop=_stop_llm_retries,
        after=_after_retry_attempt,
        before_sleep=_before_retry,
        reraise=True,
    )
    if sleep is not None:
        config["sleep"] = sleep

    transport = AsyncHTTPX2TenacityTransport(
        config=config,
        # The OpenAI SDK closes a stream at [DONE] without reading the body's
        # end, which would cost every model request a new TCP + TLS connection.
        wrapped=_BudgetedTransport(
            drain_on_close(
                (attempt_wrapper or (lambda inner: inner))(
                    wrapped_transport or runtime_transport()
                ),
                httpx2,
            )
        ),
        validate_response=_validate_llm_response,
    )
    return httpx2.AsyncClient(
        transport=transport_wrapper(transport) if transport_wrapper else transport,
        timeout=LLM_HTTP_TIMEOUT,
        follow_redirects=follow_redirects,
        auth=auth,
        event_hooks={"request": [_cap_connect_and_pool]},
    )
