from __future__ import annotations

import httpx2
import pytest
from local_runtime.skills import http_router


@pytest.fixture(autouse=True)
def _no_live_github(monkeypatch: pytest.MonkeyPatch) -> None:
    """Legacy installs download a codeload archive first; tests never reach
    GitHub. Without a test's own transport the download fails like a network
    error would, so the per-file path (mocked by those tests) runs."""

    def offline(request: httpx2.Request) -> httpx2.Response:
        raise httpx2.ConnectError("network is disabled in tests", request=request)

    monkeypatch.setattr(
        http_router,
        "make_http_client",
        lambda **kwargs: httpx2.AsyncClient(transport=httpx2.MockTransport(offline), **kwargs),
    )
