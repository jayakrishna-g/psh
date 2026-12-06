"""SSRF-checked web downloads on runtime egress.

Uses pydantic-ai's URL validation and IP pinning on every redirect, while the
runtime owns HTTP clients. Never replace this with an unchecked client.get(url).
"""

from functools import cache
from urllib.parse import urlparse

import httpx2
from pydantic_ai import _ssrf

from local_runtime.network.http import make_http_client


@cache
def agent_user_agent() -> str:
    """How the agent's downloads name themselves when the caller does not.

    Sites such as Wikimedia refuse generic library clients; a client name,
    version and contact URL is what their policies ask for.
    """
    from local_runtime.settings import PROD_WEB_CLIENT_BFF_URL
    from local_runtime.version import get_runtime_version

    contact = f" (+{PROD_WEB_CLIENT_BFF_URL})" if PROD_WEB_CLIENT_BFF_URL else ""
    return f"Cairnly/{get_runtime_version()}{contact} httpx2/{httpx2.__version__}"


# A connection that fails to open is tried once more before giving up.
CONNECT_ATTEMPTS = 2
CONNECT_TIMEOUT_SECONDS = 10


def download_failure(exc: Exception) -> str:
    """Why a download failed, in words an agent can act on.

    Some httpx2 errors carry no message (a connect timeout is ``ConnectTimeout('')``),
    and status errors name the pinned IP rather than the host.
    """
    if isinstance(exc, httpx2.TimeoutException):
        return "the server did not answer in time; this is often a passing network problem, so try again"
    if isinstance(exc, httpx2.HTTPStatusError):
        response = exc.response
        return f"the server answered {response.status_code} {response.reason_phrase}".rstrip()
    return str(exc) or type(exc).__name__


async def safe_download(
    url: str,
    allow_local: bool = False,
    max_redirects: int = 10,
    timeout: int = 30,
    headers: dict[str, str] | None = None,
    allowed_domains: list[str] | None = None,
    blocked_domains: list[str] | None = None,
) -> httpx2.Response:
    current_url = url
    effective_headers = dict(headers or {})
    if not any(key.lower() == "user-agent" for key in effective_headers):
        effective_headers["User-Agent"] = agent_user_agent()
    # A CDN node that does not answer should not hold the agent for the whole timeout.
    limits = httpx2.Timeout(timeout, connect=min(CONNECT_TIMEOUT_SECONDS, timeout))
    async with make_http_client(timeout=limits) as client:
        for hop in range(max_redirects + 1):
            request_headers = {
                key: value for key, value in effective_headers.items() if key.lower() != "host"
            }
            for attempt in range(CONNECT_ATTEMPTS):
                # Resolved afresh each attempt: a CDN's DNS may send the retry to another node.
                resolved = await _ssrf.validate_and_resolve_url(current_url, allow_local)
                _ssrf._check_domain(
                    resolved.hostname,
                    allowed_domains=allowed_domains,
                    blocked_domains=blocked_domains,
                )
                request_headers["Host"] = resolved.hostname
                try:
                    response = await client.get(
                        _ssrf.build_url_with_ip(resolved),
                        headers=request_headers,
                        extensions={"sni_hostname": resolved.hostname} if resolved.is_https else {},
                        follow_redirects=False,
                    )
                    break
                except (httpx2.ConnectError, httpx2.ConnectTimeout):
                    if attempt == CONNECT_ATTEMPTS - 1:
                        raise
            if not response.is_redirect:
                response.raise_for_status()
                return response
            if hop == max_redirects:
                raise ValueError(f"Too many redirects. Maximum allowed: {max_redirects}")
            location = response.headers.get("location")
            if not location:
                raise ValueError("Redirect response missing Location header")
            next_url = _ssrf.resolve_redirect_url(current_url, location)
            old, new = urlparse(current_url), urlparse(next_url)
            if (old.scheme, old.hostname, old.port) != (new.scheme, new.hostname, new.port):
                client.cookies.clear()
                effective_headers = {
                    key: value
                    for key, value in effective_headers.items()
                    if key.lower() not in _ssrf._SENSITIVE_HEADERS
                }
            current_url = next_url
    raise ValueError("max_redirects must not be negative")
