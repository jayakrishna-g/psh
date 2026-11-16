from __future__ import annotations

from pathlib import Path

import httpx2
import pytest
from local_runtime.settings import RuntimeSettings
from local_runtime.skills.aif_archive import AifArchiveClient, AifArchiveError


def _settings(tmp_path: Path, *, token: str) -> RuntimeSettings:
    return RuntimeSettings(
        dev_mode=True,
        data_dir=tmp_path / "data",
        db_path=tmp_path / "db.sqlite",
        lock_path=tmp_path / "runtime.lock",
        gitlab_pat=token,
    )


async def _download(client: AifArchiveClient, path: str) -> bytes:
    return await client.download_archive(
        base_url="https://gitlab.example.test/fm_deploy/aif_skills",
        project_id="fm_deploy%2Faif_skills",
        ref="main",
        path=path,
    )


@pytest.mark.asyncio
async def test_runtime_downloads_aif_archive_with_packaged_token(tmp_path: Path) -> None:
    async def handler(request: httpx2.Request) -> httpx2.Response:
        assert request.url.raw_path.split(b"?", 1)[0] == (
            b"/api/v4/projects/fm_deploy%2Faif_skills/repository/archive.tar.gz"
        )
        assert dict(request.url.params) == {
            "path": "skills/code-review",
            "sha": "main",
        }
        assert request.headers["private-token"] == "packaged-token"
        assert request.headers["accept"] == "application/gzip"
        return httpx2.Response(200, content=b"archive-bytes")

    client = AifArchiveClient(
        _settings(tmp_path, token="packaged-token"),
        transport=httpx2.MockTransport(handler),
    )

    assert await _download(client, "skills/code-review") == b"archive-bytes"


@pytest.mark.asyncio
async def test_runtime_aif_archive_preserves_bearer_token(tmp_path: Path) -> None:
    async def handler(request: httpx2.Request) -> httpx2.Response:
        assert request.headers["authorization"] == "Bearer packaged-token"
        assert "private-token" not in request.headers
        return httpx2.Response(200, content=b"archive")

    client = AifArchiveClient(
        _settings(tmp_path, token="Bearer packaged-token"),
        transport=httpx2.MockTransport(handler),
    )

    assert await _download(client, "skills/review") == b"archive"


@pytest.mark.asyncio
async def test_runtime_aif_archive_reports_auth_failure_without_token_leak(
    tmp_path: Path,
) -> None:
    async def handler(_request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(403, json={"message": "token expired"})

    client = AifArchiveClient(
        _settings(tmp_path, token="secret-packaged-token"),
        transport=httpx2.MockTransport(handler),
    )

    with pytest.raises(AifArchiveError) as exc:
        await _download(client, "skills/review")

    assert "token expired" in str(exc.value)
    assert "secret-packaged-token" not in str(exc.value)


@pytest.mark.asyncio
async def test_runtime_aif_archive_requires_a_token(tmp_path: Path) -> None:
    client = AifArchiveClient(_settings(tmp_path, token=""))

    with pytest.raises(AifArchiveError) as exc:
        await _download(client, "skills/review")

    assert "no GitLab token" in str(exc.value)
