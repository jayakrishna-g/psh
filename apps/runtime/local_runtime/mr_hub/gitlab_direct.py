"""GitLab REST calls made from this device, against the instance the user connected.

Everything the MR review surface needs from GitLab is a plain REST call with the
user's PAT. Both of those already live here: the token in
:mod:`local_runtime.mr_hub.gitlab_pat_store`, the instance URL beside it. Sending
them to the cloud mr-hub and having *it* call GitLab adds a hop that can only
subtract — and did: mr-hub talks to the one instance its deployment was started
with, so a token minted on a second GitLab connected fine and then 401'd on every
call after (issues #247, #259).

Calling from here removes the class of bug rather than one instance of it. Any
GitLab the user can reach works, with no allowlist to maintain on a server and no
wait for a deployment to catch up. It is also the pattern this file's neighbours
already use — ``/mr/by-source``, ``/gitlab/project(s)`` and the discussion
mutations have always called GitLab directly, the last of those for exactly this
reason ("so the Desktop does not depend on a newer hosted mr-hub deployment").

What stays with mr-hub is what mr-hub is actually for: Jenkins/Harness CI log
collection, diff-anchored inline comments, risk heuristics. Those carry
``X-Gitlab-Url`` so mr-hub still knows which GitLab the caller means.
"""

from __future__ import annotations

import asyncio
import os
import re
from typing import Any
from urllib.parse import quote, unquote, urlparse

import httpx2
import structlog

from local_runtime.mr_hub.gitlab_pat_store import (
    get_gitlab_pat_store,
    resolve_gitlab_url,
)
from local_runtime.network.http import make_http_client

logger = structlog.get_logger(__name__)

#: GitLab is generous with slow MR diffs; the read budget matches the proxy's.
TIMEOUT = httpx2.Timeout(30.0, read=60.0)

_ALLOWED_SCOPES = {"created_by_me", "assigned_to_me", "all"}
_ALLOWED_STATES = {"opened", "closed", "locked", "merged", "all"}

# group/project!216  or  !216  or  216
_MR_REF_RE = re.compile(r"^\s*(?:(?P<project>[\w./-]+)!)?!?(?P<iid>\d+)\s*$")
# https://host/group/project/-/merge_requests/216
_MR_URL_RE = re.compile(r"/((?:[^/]+/)+[^/]+)/-/merge_requests/(\d+)")


class GitLabError(RuntimeError):
    """A non-2xx from GitLab, carrying the status so the route can pass it on."""

    def __init__(self, status_code: int, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.message = message


class GitLabNotConnected(RuntimeError):
    """No PAT stored on this device yet."""


def project_ref(value: str | int) -> str:
    """URL-encode a numeric id or a ``group/project`` path."""

    return quote(str(value), safe="")


def _token() -> str:
    token = get_gitlab_pat_store().get_token()
    if not token:
        raise GitLabNotConnected("GitLab token not connected")
    return token


def base_url() -> str:
    """The instance the user connected, as the PAT store recorded it."""

    return resolve_gitlab_url().rstrip("/")


#: Which transport carries these calls. `glab` runs the CLI (see
#: ``mr_hub.glab_cli``), which is what an agent on this machine has; anything
#: else, including unset, keeps the HTTP client. Default stays HTTP so turning
#: the CLI on is a decision someone makes, not one a deploy makes for them.
_TRANSPORT_VAR = "CAIRNLY_MR_HUB_TRANSPORT"
_TRANSPORTS = frozenset({"http", "glab"})
_reported_unknown: set[str] = set()


def transport() -> str:
    """Which transport answers this call: ``http`` (the default) or ``glab``.

    Read per call rather than cached, so the switch takes effect on a running
    runtime without a restart.

    An unrecognised value keeps HTTP, and says so once. Silence was the problem
    worth fixing: ``glab-cli``, ``cli`` and ``glab=1`` are all plausible things
    to write, and each left an operator with a working MR Hub and no evidence
    either way about which transport had served it.
    """

    value = (os.environ.get(_TRANSPORT_VAR) or "http").strip().lower()
    if value in _TRANSPORTS:
        return value
    if value not in _reported_unknown:
        _reported_unknown.add(value)
        logger.warning(
            "gitlab_transport_unrecognised",
            variable=_TRANSPORT_VAR,
            value=value[:40],
            using="http",
            known=sorted(_TRANSPORTS),
        )
    return "http"


async def request(
    method: str,
    path: str,
    *,
    params: dict[str, Any] | None = None,
    json_body: Any = None,
) -> Any:
    """Call ``/api/v4{path}`` on the connected instance. Raises `GitLabError`.

    The call itself goes over HTTP or through ``glab``, depending on
    ``CAIRNLY_MR_HUB_TRANSPORT``. Both raise the same errors with the same status
    codes, so nothing above here can tell which one answered.
    """

    if transport() == "glab":
        from local_runtime.mr_hub import glab_cli

        return await glab_cli.request(method, path, params=params, json_body=json_body)

    url = f"{base_url()}/api/v4{path}"
    headers = {"Accept": "application/json", "PRIVATE-TOKEN": _token()}
    try:
        async with make_http_client(timeout=TIMEOUT) as client:
            response = await client.request(
                method, url, headers=headers, params=params, json=json_body
            )
    except httpx2.HTTPError as exc:
        # 502 rather than 401: unreachable is not unauthorized, and conflating
        # the two is what made the original bug so hard to read.
        raise GitLabError(502, f"GitLab unreachable: {exc}") from exc

    if response.status_code >= 400:
        try:
            detail = response.json()
        except ValueError:
            detail = None
        message = (
            detail.get("message") or detail.get("error")
            if isinstance(detail, dict)
            else None
        ) or response.text[:500] or f"GitLab {response.status_code}"
        logger.warning(
            "gitlab_direct_error",
            method=method,
            path=path,
            status=response.status_code,
            message=str(message)[:200],
        )
        raise GitLabError(response.status_code, str(message))

    if response.status_code == 204 or not response.content:
        return None
    try:
        return response.json()
    except ValueError:
        return {"detail": response.text}


#: Project fields the MR payload does not carry but the desktop needs. Checkout
#: cannot clone without a URL, and mr-hub merged these in before this call moved
#: on-device -- dropping them disabled the Checkout button with "MR has no clone
#: URL yet".
_PROJECT_FIELDS = ("http_url_to_repo", "ssh_url_to_repo", "default_branch", "path_with_namespace")


async def get_merge_request(project: str | int, mr_iid: int) -> dict[str, Any]:
    """One MR, with its project's clone URLs folded in.

    GitLab's merge-request payload has no clone URL; that lives on the project.
    The desktop needs both in one response to offer "Checkout locally", so the
    second call happens here rather than in the renderer.
    """

    data = await request("GET", f"/projects/{project_ref(project)}/merge_requests/{int(mr_iid)}")
    if not isinstance(data, dict):
        return {}
    try:
        parent = await request("GET", f"/projects/{project_ref(project)}")
    except GitLabError:
        # A readable MR whose project metadata is not readable still opens; it
        # just cannot offer checkout. Better than failing the whole detail view.
        return data
    if isinstance(parent, dict):
        for key in _PROJECT_FIELDS:
            value = parent.get(key)
            if value is not None and key not in data:
                data[key] = value
    return data


async def _resolve_direct_reference(query: str) -> dict[str, Any] | None:
    """A pasted MR URL or ``group/project!216`` resolves to that MR, not a search.

    Returns ``None`` when the query is not a direct reference, so the caller
    falls through to the list API.
    """

    raw = (query or "").strip()
    if not raw:
        return None

    # Prefer the URL path, so the host in `https://gitlab.example.com/group/…` is never mistaken
    # for part of the project namespace.
    candidate = raw
    if "://" in candidate or candidate.startswith("//"):
        parsed = urlparse(candidate if "://" in candidate else f"https:{candidate}")
        candidate = parsed.path or candidate

    project: str | None = None
    iid: int | None = None
    url_match = _MR_URL_RE.search(candidate)
    if url_match:
        project = unquote(url_match.group(1)).strip("/")
        iid = int(url_match.group(2))
    else:
        ref_match = _MR_REF_RE.match(candidate)
        if ref_match and ref_match.group("project"):
            project = ref_match.group("project")
            iid = int(ref_match.group("iid"))

    if not project or iid is None:
        return None
    try:
        mr = await get_merge_request(project, iid)
    except GitLabError:
        return None
    return mr or None


async def list_merge_requests(
    *,
    scope: str = "assigned_to_me",
    state: str = "opened",
    per_page: int = 20,
    search: str | None = None,
    page: int = 1,
    max_pages: int = 1,
) -> dict[str, Any]:
    """GET /merge_requests across every project the PAT can see.

    Mirrors what mr-hub returned — ``{items, truncated, pages_fetched}`` — so the
    renderer sees the same shape whichever side of the move it is talking to.
    """

    if scope not in _ALLOWED_SCOPES:
        scope = "assigned_to_me"
    if state not in _ALLOWED_STATES:
        state = "opened"

    query = (search or "").strip()
    if query:
        direct = await _resolve_direct_reference(query)
        if direct is not None:
            return {"items": [direct], "truncated": False, "pages_fetched": 0}

    page_size = max(1, min(int(per_page), 100))
    start_page = max(1, int(page))
    pages = max(1, min(int(max_pages), 10))

    async def _fetch_page(page_num: int) -> list[dict[str, Any]]:
        params: dict[str, Any] = {
            "scope": scope,
            "state": state,
            "per_page": page_size,
            "page": page_num,
            "order_by": "updated_at",
            "sort": "desc",
        }
        if query:
            # Substring search — finds titles like "MR-209-Split-2".
            params["search"] = query
            params["in"] = "title,description"
        data = await request("GET", "/merge_requests", params=params)
        batch = data if isinstance(data, list) else []
        return [item for item in batch if isinstance(item, dict)]

    # Page 1 first (cheap short-circuit when the user has few MRs); the rest in
    # parallel so Browse All is not five serial round trips.
    first = await _fetch_page(start_page)
    if len(first) < page_size or pages == 1:
        return {"items": first, "truncated": False, "pages_fetched": 1}

    rest = await asyncio.gather(
        *[_fetch_page(n) for n in range(start_page + 1, start_page + pages)]
    )
    items = list(first)
    pages_fetched = 1
    truncated = True
    for batch in rest:
        pages_fetched += 1
        if not batch:
            truncated = False
            break
        items.extend(batch)
        if len(batch) < page_size:
            truncated = False
            break
    else:
        # Every requested page came back full → GitLab may still have more.
        truncated = True

    # De-dupe by project+iid: an MR updated mid-walk can land on two pages.
    seen: set[tuple[Any, Any]] = set()
    unique: list[dict[str, Any]] = []
    for item in items:
        key = (item.get("project_id"), item.get("iid"))
        if key in seen:
            continue
        seen.add(key)
        unique.append(item)

    return {"items": unique, "truncated": truncated, "pages_fetched": pages_fetched}
