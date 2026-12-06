"""HTTP error types for code that can meet both httpx and httpx2.

The runtime's own egress is httpx2 (``network/http.py``), and so are
``cairnly_sdk``'s clients and the model SDKs it hands them. A dependency that
builds an httpx client of its own still raises httpx's types. A classifier
that can see a failure from either side names each
concept once, here; ``except`` and ``isinstance`` both take these tuples. Code
that owns an httpx2 client uses httpx2's types directly.
"""

from __future__ import annotations

import httpx
import httpx2

HTTPError = (httpx2.HTTPError, httpx.HTTPError)
HTTPStatusError = (httpx2.HTTPStatusError, httpx.HTTPStatusError)
RequestError = (httpx2.RequestError, httpx.RequestError)
TransportError = (httpx2.TransportError, httpx.TransportError)
TimeoutException = (httpx2.TimeoutException, httpx.TimeoutException)
ProxyError = (httpx2.ProxyError, httpx.ProxyError)
InvalidURL = (httpx2.InvalidURL, httpx.InvalidURL)
UnsupportedProtocol = (httpx2.UnsupportedProtocol, httpx.UnsupportedProtocol)
StreamError = (httpx2.StreamError, httpx.StreamError)
