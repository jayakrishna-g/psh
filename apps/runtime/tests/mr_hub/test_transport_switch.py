"""Which transport answers, and what a mistyped value does.

``CAIRNLY_MR_HUB_TRANSPORT`` is the whole of the switch: one environment read and
one branch decide whether MR Hub speaks HTTP or runs ``glab``. Nothing tested
either, so the line the feature hinges on could have regressed or been mis-set
without a single failure -- and because an unrecognised value kept HTTP in
silence, an operator who believed the CLI was on saw a working MR Hub and no
evidence either way.
"""

from __future__ import annotations

from typing import Any

import pytest
from local_runtime.mr_hub import gitlab_direct


@pytest.fixture(autouse=True)
def _forget_warnings() -> None:
    """The warning fires once per value; tests must not inherit each other's."""

    gitlab_direct._reported_unknown.clear()


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (None, "http"),
        ("", "http"),
        ("http", "http"),
        ("glab", "glab"),
        ("GLAB", "glab"),
        ("  glab  ", "glab"),
        ("\tGlAb\n", "glab"),
        ("glab-cli", "http"),
        ("glab=1", "http"),
        ("cli", "http"),
        ("true", "http"),
    ],
)
def test_what_each_setting_resolves_to(monkeypatch, value, expected) -> None:
    """Only exactly ``glab``, after stripping and lowercasing, turns the CLI on.

    The near-misses are the point: ``glab-cli``, ``glab=1`` and ``cli`` are all
    plausible things to write, and every one of them keeps HTTP.
    """

    if value is None:
        monkeypatch.delenv("CAIRNLY_MR_HUB_TRANSPORT", raising=False)
    else:
        monkeypatch.setenv("CAIRNLY_MR_HUB_TRANSPORT", value)

    assert gitlab_direct.transport() == expected


def test_an_unrecognised_value_says_so_once(monkeypatch) -> None:
    """Silence was the bug. Repetition on every GitLab call would be its own."""

    monkeypatch.setenv("CAIRNLY_MR_HUB_TRANSPORT", "glab-cli")
    warnings: list[tuple[str, dict[str, Any]]] = []
    monkeypatch.setattr(
        gitlab_direct.logger,
        "warning",
        lambda event, **kw: warnings.append((event, kw)),
    )

    for _ in range(5):
        assert gitlab_direct.transport() == "http"

    assert len(warnings) == 1
    event, fields = warnings[0]
    assert event == "gitlab_transport_unrecognised"
    assert fields["value"] == "glab-cli"
    assert fields["using"] == "http"


def test_a_recognised_value_is_not_warned_about(monkeypatch) -> None:
    monkeypatch.setenv("CAIRNLY_MR_HUB_TRANSPORT", "glab")
    warnings: list[str] = []
    monkeypatch.setattr(
        gitlab_direct.logger, "warning", lambda event, **_kw: warnings.append(event)
    )

    gitlab_direct.transport()

    assert warnings == []


@pytest.mark.asyncio
async def test_glab_actually_takes_the_call(monkeypatch) -> None:
    """The branch, not just the string it reads."""

    monkeypatch.setenv("CAIRNLY_MR_HUB_TRANSPORT", "glab")
    calls: list[tuple[str, str, Any, Any]] = []

    async def _fake(method: str, path: str, *, params: Any = None, json_body: Any = None) -> Any:
        calls.append((method, path, params, json_body))
        return {"via": "glab"}

    from local_runtime.mr_hub import glab_cli

    monkeypatch.setattr(glab_cli, "request", _fake)

    result = await gitlab_direct.request(
        "POST", "/projects/1/notes", params={"a": "b"}, json_body={"body": "hi"}
    )

    assert result == {"via": "glab"}
    assert calls == [("POST", "/projects/1/notes", {"a": "b"}, {"body": "hi"})]


@pytest.mark.asyncio
async def test_the_default_never_reaches_the_cli(monkeypatch) -> None:
    """Unset must not run a subprocess, whatever else is on the machine."""

    monkeypatch.delenv("CAIRNLY_MR_HUB_TRANSPORT", raising=False)

    async def _never(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("the HTTP transport must not call glab")

    from local_runtime.mr_hub import glab_cli

    monkeypatch.setattr(glab_cli, "request", _never)

    sent: list[str] = []

    class _Response:
        status_code = 200
        content = b"{}"

        @staticmethod
        def json() -> dict[str, Any]:
            return {}

    class _Client:
        async def __aenter__(self) -> _Client:
            return self

        async def __aexit__(self, *_exc: object) -> None:
            return None

        async def request(self, method: str, url: str, **_kw: Any) -> _Response:
            sent.append(f"{method} {url}")
            return _Response()

    monkeypatch.setattr(gitlab_direct, "make_http_client", lambda **_kw: _Client())
    monkeypatch.setattr(gitlab_direct, "_token", lambda: "test-pat-test-token")
    monkeypatch.setattr(gitlab_direct, "base_url", lambda: "https://gitlab.example.com")

    assert await gitlab_direct.request("GET", "/projects/1") == {}
    assert sent == ["GET https://gitlab.example.com/api/v4/projects/1"]


# --------------------------------------------------------------------------
# Which routes the switch actually covers
# --------------------------------------------------------------------------
class _ReachedTheDispatcher(Exception):
    """``gitlab_direct.request`` was called, so this route honours the switch."""


class _ReachedHttpxDirectly(Exception):
    """``make_http_client`` was called, so this route ignores the switch."""


class _Request:
    """The parts of a Starlette request these handlers touch."""

    def __init__(self, params: dict[str, str] | None = None, body: Any = None) -> None:
        self.query_params = params or {}
        self._body = body

    async def json(self) -> Any:
        return self._body

    async def body(self) -> bytes:
        return b"{}" if self._body is not None else b""


@pytest.fixture
def routed(monkeypatch) -> Any:
    """Both ways out of the runtime, each replaced by a distinguishable raise.

    Neither exception is one any handler catches -- `_local_gitlab` catches
    `GitLabError` and `GitLabNotConnected`, the httpx routes catch
    `http_errors.HTTPError` -- so whichever is raised escapes the handler and
    names the transport that would have carried the call.
    """

    from local_runtime.api.routes import mr_hub as routes

    def _dispatcher(*_args: Any, **_kwargs: Any) -> Any:
        raise _ReachedTheDispatcher

    def _httpx(*_args: Any, **_kwargs: Any) -> Any:
        raise _ReachedHttpxDirectly

    class _Store:
        @staticmethod
        def get_token() -> str:
            return "test-pat-test-token"

    monkeypatch.setenv("CAIRNLY_MR_HUB_TRANSPORT", "glab")
    monkeypatch.setattr(gitlab_direct, "request", _dispatcher)
    monkeypatch.setattr(routes, "make_http_client", _httpx)
    monkeypatch.setattr(routes, "get_gitlab_pat_store", lambda: _Store())
    monkeypatch.setattr(routes, "resolve_gitlab_url", lambda: "https://gitlab.example.com")
    return routes


#: Every MR Hub route that reaches GitLab from this device, and the way out it
#: takes. The flow doc used to say the switch covered all of them; it covers
#: the first group. The second group calls `make_http_client` itself, so it
#: ignores the variable in both directions -- including two writes a reviewer
#: uses constantly, replying to a thread and resolving one.
_HONOURS_THE_SWITCH = [
    ("GET /mr/list", lambda r: r.list_mrs(request=_Request(), auth=None, settings=None)),
    ("GET /mr/{p}/{iid}", lambda r: r.get_mr(project_id=1, mr_iid=2, auth=None, settings=None)),
    ("GET .../changes", lambda r: r.get_mr_changes(project_id=1, mr_iid=2, auth=None, settings=None)),
    ("GET .../discussions", lambda r: r.get_mr_discussions(project_id=1, mr_iid=2, auth=None, settings=None)),
    ("GET .../approvals", lambda r: r.get_mr_approvals(project_id=1, mr_iid=2, auth=None, settings=None)),
    ("POST .../comments", lambda r: r.post_mr_comment(
        project_id=1, mr_iid=2, request=_Request(body={"body": "a note"}), auth=None, settings=None)),
    ("POST .../approve", lambda r: r.approve_mr(project_id=1, mr_iid=2, auth=None, settings=None)),
    ("POST .../unapprove", lambda r: r.unapprove_mr(project_id=1, mr_iid=2, auth=None, settings=None)),
    ("PUT .../merge", lambda r: r.merge_mr(
        project_id=1, mr_iid=2, request=_Request(body={}), auth=None, settings=None)),
]

_STAYS_ON_HTTPX = [
    ("POST .../discussions/{id}/reply", lambda r: r.reply_to_mr_discussion(
        project_id=1, mr_iid=2, discussion_id="d1", request=_Request(body={"body": "a reply"}),
        auth=None, settings=None)),
    ("PUT .../discussions/{id}", lambda r: r.set_mr_discussion_resolved(
        project_id=1, mr_iid=2, discussion_id="d1", request=_Request(body={"resolved": True}),
        auth=None, settings=None)),
    ("GET /mr/by-source", lambda r: r.find_mrs_by_source(
        source_project_path="group/project", source_branch="main", auth=None, settings=None)),
    ("GET /gitlab/project", lambda r: r.get_gitlab_project(
        project_path="group/project", auth=None, settings=None)),
    ("GET /gitlab/projects", lambda r: r.list_gitlab_projects(auth=None, settings=None)),
    ("POST /mr", lambda r: r.create_mr_for_workspace(request=_Request(body={
        "source_project_path": "group/project", "source_branch": "topic",
        "target_branch": "master", "title": "a title"}), auth=None, settings=None)),
]


@pytest.mark.parametrize(("name", "call"), _HONOURS_THE_SWITCH, ids=[n for n, _ in _HONOURS_THE_SWITCH])
@pytest.mark.asyncio
async def test_these_routes_go_through_the_switch(routed, name, call) -> None:
    with pytest.raises(_ReachedTheDispatcher):
        await call(routed)


@pytest.mark.parametrize(("name", "call"), _STAYS_ON_HTTPX, ids=[n for n, _ in _STAYS_ON_HTTPX])
@pytest.mark.asyncio
async def test_these_routes_ignore_the_switch(routed, name, call) -> None:
    """Pinned so the flow doc and the code cannot drift apart again.

    This is not an assertion that the split is right -- it is an assertion that
    it is *known*. Moving one of these onto `gitlab_direct.request`, which is
    what finishing the job would mean, fails here and sends whoever does it to
    the table in the flow doc.
    """

    with pytest.raises(_ReachedHttpxDirectly):
        await call(routed)
