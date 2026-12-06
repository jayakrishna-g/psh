"""One egress path for every outbound HTTP request the runtime makes.

Before this module, each outbound call site built its own ``httpx2.AsyncClient``
and each one had to remember the process's network policy on its own: which
trust store to verify against, that an explicit ``transport=`` makes httpx2
ignore ``verify=`` *and* stop honouring ``HTTPS_PROXY``/``NO_PROXY``, and that
pooled sockets go stale after a VPN re-handshake unless someone drops them.
Twenty-seven sites, each getting most of that right. The 2026-09-07 CorpLink
incident found the ones that did not.

This is the axios-interceptor shape for httpx2: policy lives in a transport, and
clients are thin. There is exactly one :class:`RuntimeTransport` per process;
every client built by :func:`make_http_client` — and every SDK that accepts an
``http_client`` — shares it. What it owns:

* **Trust.** The inner connection pool verifies with ``network/tls.py``'s
  process-wide context. No call site passes ``verify=`` any more.
* **Proxies.** ``HTTPS_PROXY``/``HTTP_PROXY``/``ALL_PROXY``/``NO_PROXY`` are
  honoured for every request, including the ones behind a custom transport,
  which httpx2 would otherwise silently route direct.
* **Recovery.** Connect-class failures are counted; a run of them with no
  success in between drops the whole pool, so the next request opens fresh
  sockets instead of reusing ones the tunnel no longer carries. The
  connectivity loop's proactive reset (``network/egress.py``) arrives here too,
  so there is one place that rebuilds egress, reached from two directions.
* **Diagnosis.** Every transport failure is named through
  ``connectivity_failure_reason`` and logged once, with the host, so a support
  bundle says ``connection_refused`` rather than ``ConnectError``.

The stack is httpx2, ``cairnly_sdk``'s clients included: the runtime hands them
:func:`make_http_client` or :func:`runtime_transport`.

A reset never cuts a request that is mid-flight. The pool being replaced stays
alive until the last response streaming from it is closed — an LLM turn on a
long SSE stream keeps its socket; only *new* requests go to the fresh pool.
IP-pinned/SNI requests share policy but use one-shot pools, since reusing a
connection keyed only by IP cannot validate another hostname's TLS identity.
"""

from __future__ import annotations

import asyncio
import ipaddress
import os
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from typing import Any, cast

import anyio
import httpx2
import structlog

from local_runtime.network.egress import EgressRecycler, register_egress_reset
from local_runtime.network.failures import connectivity_failure_reason
from local_runtime.network.tls import ssl_context
from local_runtime.runtime.cancellation import join_owned_task

logger = structlog.get_logger(__name__)


# The inner pool holder is built from httpx2's real client class, captured at
# import. Tests replace ``httpx2.AsyncClient`` with fakes to intercept the
# *outer* clients this module hands out; the pool holder is an implementation
# detail of the transport, not a client anyone should be able to fake.
_PoolClient = httpx2.AsyncClient

#: Consecutive transport-level failures, with no success anywhere in between,
#: before the pool is dropped. One is too few — a single MCP server resetting
#: its connection says nothing about the sockets to the gateway — but a stale
#: pool fails every request, so three arrive within milliseconds of each other
#: while unrelated healthy traffic keeps zeroing the count.
REACTIVE_FAILURE_THRESHOLD = 3

#: Minimum seconds between two reactive resets. Rebuilding costs every client
#: a fresh TCP and TLS handshake, and a link that is genuinely down keeps
#: failing after the rebuild — past the first, the problem is not the pool.
REACTIVE_COOLDOWN_SECONDS = 10.0

#: Failure reasons that point at *this process's* sockets or route rather than
#: at the peer. A certificate the store does not trust, a name that does not
#: resolve, or a peer that is slow are each a different fault, and a rebuilt
#: pool would meet them again unchanged.
_RESET_REASONS = frozenset(
    {
        "connection_failed",
        "connection_refused",
        "network_unreachable",
        "host_unreachable",
        "proxy_failed",
    }
)

#: Exception classes that can carry one of those reasons. Timeouts are absent
#: on purpose — ``ConnectTimeout`` is a new socket that got no answer, which a
#: rebuild cannot change, and ``ReadTimeout`` is a slow peer.
_RESET_TRIGGERS: tuple[type[httpx2.TransportError], ...] = (
    httpx2.ConnectError,
    httpx2.ProxyError,
    httpx2.RemoteProtocolError,
    httpx2.ReadError,
    httpx2.WriteError,
    httpx2.CloseError,
)

#: Environment variables that route egress. Logged as present/absent only —
#: corporate proxy URLs routinely embed ``user:password@``.
PROXY_ENV_VARS = (
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "https_proxy",
    "http_proxy",
    "all_proxy",
    "no_proxy",
)


def is_loopback_host(host: str) -> bool:
    normalized = host.lower().strip("[]")
    if normalized == "localhost" or normalized.endswith(".localhost"):
        return True
    try:
        return ipaddress.ip_address(normalized).is_loopback
    except ValueError:
        return False


async def _cancellable_http[T](
    operation: Awaitable[T],
    *,
    close_unclaimed: Callable[[T], Awaitable[None]] | None = None,
) -> T:
    """Cancel HTTP work through AnyIO so HTTPcore can shield its own cleanup.

    Direct Task.cancel() bypasses HTTPcore's AnyIO shields. Keep it on the
    caller, cancel the owned operation's scope instead, and join the operation
    before releasing its connection. This covers cleanup inside send/read, not
    just the response's eventual explicit aclose().
    """
    scope = anyio.CancelScope()

    async def run() -> T:
        with scope:
            return await operation
        # The scope suppressed its cancellation after HTTPcore unwound.
        raise asyncio.CancelledError

    task = asyncio.create_task(run())
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError as cancelled:
        scope.cancel()

        async def finish() -> None:
            try:
                result = await task
            except asyncio.CancelledError:
                return
            if close_unclaimed is not None:
                # Completion and cancellation can win in the same loop turn.
                # A response the caller never received still needs closing.
                await close_unclaimed(result)

        try:
            await join_owned_task(asyncio.create_task(finish()))
        except BaseException as cleanup_error:
            raise cancelled from cleanup_error
        raise


class _Pool:
    """One generation of connections, retired rather than closed under load.

    The holder is an ``httpx2.AsyncClient`` rather than a bare
    ``AsyncHTTPTransport`` because the client is where httpx2 keeps the proxy
    machinery: it reads the environment, builds one transport per proxy plus
    the direct one, and matches ``NO_PROXY`` patterns per URL. Reimplementing
    that here would drift from httpx2's own semantics on the first edge case.
    """

    def __init__(self, client: httpx2.AsyncClient) -> None:
        self.client = client
        self.in_flight = 0
        self.retired = False
        self._close_task: asyncio.Task[None] | None = None

    def route(self, url: httpx2.URL) -> httpx2.AsyncBaseTransport:
        # The one private call this module depends on; tests pin that it
        # exists so an httpx2 upgrade fails loudly instead of routing direct.
        if is_loopback_host(url.host):
            return self.client._transport
        return self.client._transport_for_url(url)

    def acquire(self) -> None:
        self.in_flight += 1

    async def release(self) -> None:
        self.in_flight -= 1
        if self.retired and self.in_flight == 0:
            await self._close()

    async def retire(self) -> None:
        self.retired = True
        if self.in_flight == 0:
            await self._close()

    async def _close(self) -> None:
        if self._close_task is None:
            self._close_task = asyncio.create_task(self._close_client())
        await join_owned_task(self._close_task)

    async def _close_client(self) -> None:
        try:
            await self.client.aclose()
        except Exception:
            # The sockets may already be gone — that is usually why we are here.
            logger.debug("egress_pool_close_failed", exc_info=True)


class _TrackedStream(httpx2.AsyncByteStream):
    """A response body that hands its pool back when it is closed."""

    def __init__(
        self,
        inner: httpx2.AsyncByteStream,
        pool: _Pool,
        on_failure: Callable[[Exception], Awaitable[None]],
        on_success: Callable[[], None],
    ) -> None:
        self._inner = inner
        self._pool = pool
        self._close_task: asyncio.Task[None] | None = None
        self._on_failure = on_failure
        self._on_success = on_success

    async def __aiter__(self) -> AsyncIterator[bytes]:
        iterator = self._inner.__aiter__()
        try:
            while True:
                try:
                    chunk = await _cancellable_http(anext(iterator))
                except StopAsyncIteration:
                    break
                yield chunk
        except asyncio.CancelledError:
            # Also close if cancellation won after a read completed. No read is
            # left running when _cancellable_http returns or raises.
            await self.aclose()
            raise
        except _RESET_TRIGGERS as exc:
            await self._on_failure(exc)
            raise
        else:
            # Headers alone do not establish success: a broken socket may fail
            # while delivering the body. Cancellation/early close is neither.
            self._on_success()

    async def aclose(self) -> None:
        if self._close_task is None:
            self._close_task = asyncio.create_task(self._close())
        await join_owned_task(self._close_task)

    async def _close(self) -> None:
        try:
            await self._inner.aclose()
        finally:
            # Keep the reservation until HTTPcore has returned or closed the
            # connection. Cancellation must not report a still-active socket as
            # released, or let pool retirement abandon it halfway through close.
            await self._pool.release()


class RuntimeTransport(httpx2.AsyncBaseTransport):
    """The process-wide interceptor every outbound request passes through.

    ``build_pool`` and ``recycler`` are injectable so the policy can be tested
    against fakes; production uses :func:`runtime_transport`, which builds the
    pool from the real environment and the shared trust context.
    """

    def __init__(
        self,
        *,
        build_pool: Callable[[], httpx2.AsyncClient] | None = None,
        recycler: EgressRecycler | None = None,
    ) -> None:
        self._build_pool = build_pool or _build_pool_client
        self._recycler = recycler or EgressRecycler(
            failure_threshold=REACTIVE_FAILURE_THRESHOLD,
            cooldown_seconds=REACTIVE_COOLDOWN_SECONDS,
        )
        self._pool: _Pool | None = None
        self._generation = 0

    @property
    def generation(self) -> int:
        """How many times the pool has been (re)built; for tests and logs."""

        return self._generation

    @property
    def pool_client(self) -> httpx2.AsyncClient:
        """The current pool holder. Exposed for tests that inspect its TLS."""

        return self._current().client

    def _current(self) -> _Pool:
        if self._pool is None:
            self._pool = _Pool(self._build_pool())
            self._generation += 1
        return self._pool

    async def handle_async_request(self, request: httpx2.Request) -> httpx2.Response:
        if "sni_hostname" in request.extensions:
            # IP-pinned downloads carry the real TLS hostname separately.
            # httpx2 keys connections by URL origin (the IP), not by SNI. Never
            # reuse that socket for another hostname or redirect hop.
            pool = _Pool(self._build_pool())
            pool.retired = True  # Close this one-shot pool when its body closes.
        else:
            pool = self._current()
        pool.acquire()
        try:
            response = await _cancellable_http(
                pool.route(request.url).handle_async_request(request),
                close_unclaimed=lambda response: response.aclose(),
            )
        except _RESET_TRIGGERS as exc:
            await pool.release()
            await self._note_failure(request, exc)
            raise
        except BaseException:
            await pool.release()
            raise

        if response.is_stream_consumed:
            self._recycler.record_success()
            await pool.release()
            return response
        # The body streams from this pool's socket after we return; the pool
        # stays alive until that stream is closed, even across a reset.
        response.stream = _TrackedStream(
            # An async transport's response streams asynchronously.
            cast(httpx2.AsyncByteStream, response.stream),
            pool,
            lambda exc: self._note_failure(request, exc),
            self._recycler.record_success,
        )
        return response

    async def _note_failure(self, request: httpx2.Request, exc: Exception) -> None:
        reason = connectivity_failure_reason(exc)
        logger.warning(
            "egress_request_failed",
            reason=reason,
            host=request.url.host,
            method=request.method,
            error_type=type(exc).__name__,
        )
        if reason not in _RESET_REASONS:
            return
        if self._recycler.record_failure():
            await self.reset(reason=f"consecutive_{reason}")

    async def reset(self, *, reason: str) -> None:
        """Retire the current pool; the next request opens fresh sockets.

        In-flight requests keep the pool they started on until their response
        is closed. Trust is re-read on the rebuild: the pool is constructed
        from ``ssl_context()``, so a reset that follows ``reset_ssl_context()``
        — the connectivity loop's order — picks up a rotated enterprise root.
        """

        old = self._pool
        self._pool = None
        logger.info(
            "egress_pool_reset",
            reason=reason,
            generation=self._generation,
            in_flight=old.in_flight if old is not None else 0,
        )
        if old is not None:
            await old.retire()

    async def aclose(self) -> None:
        """Deliberately a no-op.

        httpx2 closes a client's transport when the client closes, and clients
        are short-lived by design here (``async with make_http_client(...)``).
        The pool outlives them; :meth:`shutdown` closes it.
        """

    async def shutdown(self) -> None:
        """Close the pool for real. Process teardown only."""

        old = self._pool
        self._pool = None
        if old is not None:
            await old.retire()


RUNTIME_KEEPALIVE_EXPIRY_SECONDS = 60.0


def _build_pool_client() -> httpx2.AsyncClient:
    # Sharing the policy must not turn httpx2's per-client default into a
    # process-wide cap of 100 active streams. Bound idle sockets, not user turns.
    # Keep idle sockets for a minute, not httpx2's 5 s: an agent step usually
    # follows a tool run of several seconds, and a new connection costs ~0.5 s
    # of handshakes over the VPN (cairnly-gateway keeps idle connections >70 s).
    return _PoolClient(
        verify=ssl_context(),
        trust_env=True,
        limits=httpx2.Limits(
            max_connections=None,
            max_keepalive_connections=20,
            keepalive_expiry=RUNTIME_KEEPALIVE_EXPIRY_SECONDS,
        ),
    )


def log_proxy_environment(environ: Mapping[str, str] | None = None) -> tuple[str, ...]:
    """Record which proxy variables are set — names only, never values."""

    source = os.environ if environ is None else environ
    configured = tuple(name for name in PROXY_ENV_VARS if (source.get(name) or "").strip())
    logger.info("proxy_environment", configured=list(configured))
    return configured


_transport: RuntimeTransport | None = None
_unregister_reset: Callable[[], None] | None = None


def runtime_transport() -> RuntimeTransport:
    """The process-wide transport, created on first use.

    Registration with the egress reset registry happens here, once, so the
    connectivity loop's decision reaches this pool without any client owner
    having to subscribe on its own — the omission that left the LLM and
    marketplace pools stale in the first version of the 7.2 fix.
    """

    if _transport is None:
        _install_transport(RuntimeTransport())
        log_proxy_environment()
    assert _transport is not None
    return _transport


def _install_transport(transport: RuntimeTransport) -> None:
    """Make ``transport`` the process singleton and subscribe it to egress resets."""

    global _transport, _unregister_reset
    if _unregister_reset is not None:
        _unregister_reset()

    async def _reset_from_connectivity_loop() -> None:
        await transport.reset(reason="connectivity_probes_failing")

    _transport = transport
    _unregister_reset = register_egress_reset("runtime_transport", _reset_from_connectivity_loop)


async def shutdown_runtime_transport() -> None:
    """Close the process pool and forget the singleton. Teardown and tests."""

    global _transport, _unregister_reset
    transport, _transport = _transport, None
    if _unregister_reset is not None:
        _unregister_reset()
        _unregister_reset = None
    if transport is not None:
        await transport.shutdown()


FORBIDDEN_CLIENT_KWARGS = (
    "verify",
    "transport",
    "trust_env",
    "proxy",
    "proxies",
    "mounts",
    "cert",
)


def make_http_client(*, timeout: httpx2.Timeout | float, **kwargs: Any) -> httpx2.AsyncClient:
    """An ``httpx2.AsyncClient`` on the process transport.

    ``timeout`` is mandatory on purpose: the library default waits forever on a
    dead proxy. Everything the transport owns — trust, proxies, the pool — is
    refused as a keyword so a call site cannot quietly opt back out of policy.
    """

    for name in FORBIDDEN_CLIENT_KWARGS:
        if name in kwargs:
            raise TypeError(
                f"make_http_client() does not accept {name!r}: the process "
                "transport owns TLS trust, proxy routing and the connection pool"
            )
    return httpx2.AsyncClient(transport=runtime_transport(), timeout=timeout, **kwargs)


def make_sync_http_client(*, timeout: httpx2.Timeout | float, **kwargs: Any) -> httpx2.Client:
    """Short-lived synchronous probes share trust/proxy policy, without an async pool."""
    for name in FORBIDDEN_CLIENT_KWARGS:
        if name in kwargs:
            raise TypeError(f"make_sync_http_client() does not accept {name!r}")
    return httpx2.Client(verify=ssl_context(), trust_env=True, timeout=timeout, **kwargs)


def make_local_http_client(*, timeout: httpx2.Timeout | float, **kwargs: Any) -> httpx2.AsyncClient:
    """Daemon-to-daemon loopback control must bypass ambient proxies."""
    return httpx2.AsyncClient(trust_env=False, timeout=timeout, **kwargs)


def make_local_sync_http_client(*, timeout: httpx2.Timeout | float, **kwargs: Any) -> httpx2.Client:
    """Short-lived CLI control calls to a local daemon; no proxy or shared event loop."""
    return httpx2.Client(trust_env=False, timeout=timeout, **kwargs)
