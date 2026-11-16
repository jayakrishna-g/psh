"""Download AIF skill archives for runtime-owned installation."""

from __future__ import annotations

from typing import Any
from urllib.parse import unquote

import httpx2
from local_runtime.network.http import runtime_transport
from local_runtime.settings import RuntimeSettings


class AifArchiveError(RuntimeError):
    def __init__(self, message: str, *, status_code: int = 503) -> None:
        super().__init__(message)
        self.status_code = status_code


def _auth_headers(token: str) -> dict[str, str]:
    if token.lower().startswith("bearer "):
        return {"Authorization": token}
    return {"PRIVATE-TOKEN": token}


def _is_gitlab_sign_in_redirect(response: httpx2.Response) -> bool:
    urls = [
        str(response.url),
        *(redirect.headers.get("location", "") for redirect in response.history),
    ]
    return any("/users/sign_in" in url or "/users/auth/" in url for url in urls)


def _auth_failure_message(response: httpx2.Response | None = None) -> str:
    detail = ""
    if response is not None:
        try:
            body: Any = response.json()
        except ValueError:
            body = None
        if isinstance(body, dict):
            raw_detail = body.get("error_description") or body.get("message") or body.get("error")
            if isinstance(raw_detail, str) and raw_detail.strip():
                detail = f" GitLab says: {raw_detail.strip()}"
    return (
        "AIF archive auth failed - check the token in "
        f"GITLAB_PAT/GITLAB_PRIVATE_TOKEN.{detail}"
    )


class AifArchiveClient:
    def __init__(
        self,
        settings: RuntimeSettings,
        *,
        transport: httpx2.AsyncBaseTransport | None = None,
    ) -> None:
        self.settings = settings
        self._transport = transport

    async def download_archive(
        self,
        *,
        base_url: str,
        project_id: str,
        ref: str,
        path: str,
    ) -> bytes:
        token = self.settings.gitlab_pat.strip()
        if not token:
            raise AifArchiveError(
                "AIF archive unavailable - no GitLab token is configured "
                "(set GITLAB_PAT or GITLAB_PRIVATE_TOKEN).",
            )
        project_id = project_id.strip()
        ref = ref.strip()
        if not project_id or not ref or not path.strip():
            raise AifArchiveError(
                "Marketplace returned an incomplete AIF archive location.",
                status_code=502,
            )
        base = self._api_base_from_catalog_url(base_url, project_id)
        url = f"{base}/api/v4/projects/{project_id}/repository/archive.tar.gz"
        headers = {"Accept": "application/gzip", **_auth_headers(token)}
        try:
            # Injected by tests; production rides the process transport.
            transport = self._transport or runtime_transport()
            async with httpx2.AsyncClient(
                timeout=30.0,
                transport=transport,
                headers=headers,
                follow_redirects=True,
            ) as client:
                response = await client.get(url, params={"path": path, "sha": ref})
        except httpx2.HTTPError as exc:
            raise AifArchiveError(f"AIF archive download failed: {exc}") from exc
        if _is_gitlab_sign_in_redirect(response) or response.status_code in {401, 403}:
            raise AifArchiveError(_auth_failure_message(response))
        if response.status_code != 200:
            raise AifArchiveError(f"AIF archive download failed ({response.status_code}).")
        return response.content

    @staticmethod
    def _api_base_from_catalog_url(base_url: str, project_id: str = "") -> str:
        """The instance root of a catalog URL such as ``https://host/group/repo/-/tree/x``."""
        base_url = base_url.rstrip("/").split("/-", 1)[0].rstrip("/")
        project_path = unquote(project_id).strip("/")
        if project_path and base_url.endswith("/" + project_path):
            return base_url[: -len(project_path) - 1]
        return base_url
