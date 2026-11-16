"""Shared classification for network failures crossing Runtime boundaries."""

from __future__ import annotations

import errno
import socket
import ssl

import aiohttp

from local_runtime.network import errors as http_errors


def _exception_chain(exc: BaseException) -> list[BaseException]:
    chain: list[BaseException] = []
    current: BaseException | None = exc
    seen: set[int] = set()
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        chain.append(current)
        current = current.__cause__ or current.__context__
    return chain


# Windows reports connect failures through two distinct code spaces for the same
# conditions. The WSA codes (10xxx) are what a raw winsock call returns; the
# asyncio proactor loop surfaces the equivalent Win32 system codes (12xx)
# instead. A table covering only one space silently loses the cause: on
# 2026-09-08 a refused connection arrived as winerror 1225 with errno 22
# (EINVAL, carrying no meaning here), matched nothing, and fell through to the
# `connection_failed` catch-all — which is why three CorpLink incidents produced
# no diagnosable signal. Both spaces are listed so the reason survives either
# path.
_CONNECT_REASON_BY_WINERROR: dict[int, str] = {
    1225: "connection_refused",  # ERROR_CONNECTION_REFUSED
    10061: "connection_refused",  # WSAECONNREFUSED
    1231: "network_unreachable",  # ERROR_NETWORK_UNREACHABLE
    10050: "network_unreachable",  # WSAENETDOWN
    10051: "network_unreachable",  # WSAENETUNREACH
    1232: "host_unreachable",  # ERROR_HOST_UNREACHABLE
    10064: "host_unreachable",  # WSAEHOSTDOWN
    10065: "host_unreachable",  # WSAEHOSTUNREACH
}

# errno names are resolved defensively: not every name exists on every platform,
# and this module is imported on the Windows path being diagnosed.
_CONNECT_REASON_BY_ERRNO: dict[int, str] = {
    value: reason
    for name, reason in (
        ("ECONNREFUSED", "connection_refused"),
        ("ENETUNREACH", "network_unreachable"),
        ("ENETDOWN", "network_unreachable"),
        ("EHOSTUNREACH", "host_unreachable"),
        ("EHOSTDOWN", "host_unreachable"),
    )
    if (value := getattr(errno, name, None)) is not None
}


def _connect_failure_reason(chain: list[BaseException]) -> str | None:
    """Name the OS-level connect failure carried anywhere in the chain."""

    for item in chain:
        if not isinstance(item, OSError):
            continue
        winerror = getattr(item, "winerror", None)
        if winerror in _CONNECT_REASON_BY_WINERROR:
            return _CONNECT_REASON_BY_WINERROR[winerror]
        # errno is only consulted when the Windows code says nothing: the
        # proactor loop reports errno 22 alongside a meaningful winerror, and
        # trusting errno there would answer with noise.
        if winerror is None and item.errno in _CONNECT_REASON_BY_ERRNO:
            return _CONNECT_REASON_BY_ERRNO[item.errno]
    return None


def connectivity_failure_reason(exc: Exception) -> str:
    """Return a stable diagnostic reason without exposing transport text."""

    chain = _exception_chain(exc)
    message = " ".join(str(item) for item in chain).lower()
    if any(isinstance(item, (*http_errors.TimeoutException, TimeoutError)) for item in chain):
        return "timeout"
    if any(isinstance(item, http_errors.ProxyError) for item in chain):
        return "proxy_failed"
    if any(isinstance(item, ssl.SSLError) for item in chain):
        return "tls_failed"
    if any(
        isinstance(item, socket.gaierror)
        or getattr(item, "winerror", None) in {11001, 11002, 11003, 11004}
        for item in chain
    ):
        return "dns_failed"
    if any(
        isinstance(item, OSError)
        and (
            getattr(item, "winerror", None) == 10013
            or (
                item.errno in {errno.EACCES, errno.EPERM}
                and any(token in str(item).lower() for token in ("socket", "network"))
            )
        )
        for item in chain
    ):
        return "socket_forbidden"
    if (connect_reason := _connect_failure_reason(chain)) is not None:
        return connect_reason
    # Some transports discard the original OSError. Keep narrow fallbacks for
    # Windows socket text without treating unrelated file permissions as a
    # blocked network.
    if any(token in message for token in ("winerror 10013", "wsaeacces", "access forbidden")):
        return "socket_forbidden"
    if any(
        token in message
        for token in (
            "enotfound",
            "getaddrinfo",
            "name or service not known",
            "nodename nor servname",
        )
    ):
        return "dns_failed"
    if any(token in message for token in ("certificate", "ssl", "tls")):
        return "tls_failed"
    return "connection_failed"


def is_network_transport_failure(exc: Exception) -> bool:
    """Distinguish transport failures from HTTP and application failures."""

    chain = _exception_chain(exc)
    # errno availability varies by platform. Resolve names defensively because
    # this module is imported on the Windows path we are trying to diagnose.
    network_errnos = {
        value
        for name in (
            "ECONNABORTED",
            "ECONNREFUSED",
            "ECONNRESET",
            "EHOSTUNREACH",
            "ENETDOWN",
            "ENETRESET",
            "ENETUNREACH",
            "ETIMEDOUT",
        )
        if (value := getattr(errno, name, None)) is not None
    }
    network_winerrors = {
        1225,  # ERROR_CONNECTION_REFUSED (proactor loop)
        1231,  # ERROR_NETWORK_UNREACHABLE (proactor loop)
        1232,  # ERROR_HOST_UNREACHABLE (proactor loop)
        10013,  # WSAEACCES
        10050,  # WSAENETDOWN
        10051,  # WSAENETUNREACH
        10053,  # WSAECONNABORTED
        10054,  # WSAECONNRESET
        10060,  # WSAETIMEDOUT
        10061,  # WSAECONNREFUSED
        10064,  # WSAEHOSTDOWN
        10065,  # WSAEHOSTUNREACH
        11001,  # WSAHOST_NOT_FOUND
        11002,
        11003,
        11004,
    }
    if any(
        isinstance(
            item,
            (
                *http_errors.TransportError,
                aiohttp.ClientConnectionError,
                aiohttp.ServerTimeoutError,
                socket.gaierror,
                ssl.SSLError,
                TimeoutError,
            ),
        )
        for item in chain
    ):
        return True
    if any(
        isinstance(item, OSError)
        and (
            item.errno in network_errnos
            or getattr(item, "winerror", None) in network_winerrors
            or (
                item.errno in {errno.EACCES, errno.EPERM}
                and any(token in str(item).lower() for token in ("socket", "network"))
            )
        )
        for item in chain
    ):
        return True
    message = " ".join(str(item) for item in chain).lower()
    return any(
        token in message
        for token in (
            "winerror 10013",
            "wsaeacces",
            "socket access forbidden",
            "enotfound",
            "getaddrinfo",
            "name or service not known",
            "nodename nor servname",
        )
    )
