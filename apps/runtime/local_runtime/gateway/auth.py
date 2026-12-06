"""Bearer-token middleware for gateway HTTP clients."""

from __future__ import annotations

from collections.abc import AsyncGenerator
from typing import TYPE_CHECKING

import httpx2

if TYPE_CHECKING:
    from local_runtime.auth.facade import AuthFacade


class RuntimeBearerAuth(httpx2.Auth):
    requires_response_body = True

    def __init__(self, auth: AuthFacade) -> None:
        self._auth = auth

    async def async_auth_flow(
        self, request: httpx2.Request
    ) -> AsyncGenerator[httpx2.Request, httpx2.Response]:
        token = await self._auth.load_access_token()
        if token:
            request.headers["Authorization"] = f"Bearer {token}"
        response = yield request
        if response.status_code != 401 or not token:
            return
        await response.aread()
        # Ask Supabase whether the session is still valid (refreshing the
        # access token if it is due) so provider/feature 401s stay scoped,
        # while a definitively invalid Cairnly session is cleared by AuthFacade.
        await self._auth.refresh_authenticated_user(force=True)
