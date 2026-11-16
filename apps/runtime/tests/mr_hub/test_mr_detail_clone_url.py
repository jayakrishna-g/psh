"""The MR detail must carry its project's clone URL.

GitLab's merge-request payload has no clone URL -- that lives on the project.
mr-hub merged the two before this call moved on-device in !638, and the move
dropped the merge: MrCheckoutBar reads `http_url_to_repo`, found nothing, and
disabled Checkout with "MR has no clone URL yet". Nothing failed loudly; the
button simply stopped working, which is why no test caught it.
"""

from __future__ import annotations

import pytest
from local_runtime.mr_hub import gitlab_direct


@pytest.mark.asyncio
async def test_mr_detail_carries_the_project_clone_urls(monkeypatch) -> None:
    calls: list[str] = []

    async def fake_request(method, path, *, params=None, json_body=None):
        calls.append(path)
        if path.endswith("/merge_requests/7"):
            return {"iid": 7, "title": "t", "project_id": 42}
        return {
            "http_url_to_repo": "https://gitlab.example/g/p.git",
            "ssh_url_to_repo": "git@gitlab.example:g/p.git",
            "default_branch": "master",
            "path_with_namespace": "g/p",
        }

    monkeypatch.setattr(gitlab_direct, "request", fake_request)
    mr = await gitlab_direct.get_merge_request(42, 7)

    assert mr["http_url_to_repo"] == "https://gitlab.example/g/p.git"
    assert mr["default_branch"] == "master"
    assert mr["path_with_namespace"] == "g/p"
    # The MR's own fields survive the merge.
    assert mr["iid"] == 7
    assert len(calls) == 2, "the project is fetched exactly once alongside the MR"


@pytest.mark.asyncio
async def test_mr_detail_survives_an_unreadable_project(monkeypatch) -> None:
    """A readable MR in a project whose metadata is not readable still opens."""

    async def fake_request(method, path, *, params=None, json_body=None):
        if path.endswith("/merge_requests/7"):
            return {"iid": 7, "title": "t"}
        raise gitlab_direct.GitLabError(403, "Forbidden")

    monkeypatch.setattr(gitlab_direct, "request", fake_request)
    mr = await gitlab_direct.get_merge_request(42, 7)

    assert mr["iid"] == 7
    assert "http_url_to_repo" not in mr


@pytest.mark.asyncio
async def test_mr_fields_win_over_project_fields(monkeypatch) -> None:
    """Never let the project overwrite something the MR already stated."""

    async def fake_request(method, path, *, params=None, json_body=None):
        if path.endswith("/merge_requests/7"):
            return {"iid": 7, "default_branch": "from-mr"}
        return {"default_branch": "from-project", "http_url_to_repo": "u"}

    monkeypatch.setattr(gitlab_direct, "request", fake_request)
    mr = await gitlab_direct.get_merge_request(42, 7)

    assert mr["default_branch"] == "from-mr"
    assert mr["http_url_to_repo"] == "u"
