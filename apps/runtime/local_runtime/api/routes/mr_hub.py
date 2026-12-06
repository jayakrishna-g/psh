"""BFF for /api/mr-hub/* — GitLab on this device, mr-hub for the rest.

The desktop renderer's MR Hub feature talks to ``/api/mr-hub/...`` on the
local runtime (same pattern the web client uses on its FastAPI BFF).

Routes split by what they actually need:

* **On-device** (:mod:`local_runtime.mr_hub.gitlab_direct`) — everything that is
  a plain GitLab REST call: the MR list, an MR and its changes, discussions,
  approvals, comments, merge, project lookups. The PAT and the instance URL are
  both already here, so the cloud hop could only add a failure mode, and did:
  mr-hub talks to the single GitLab its deployment was started with, so a token
  from a second instance connected fine and then 401'd on everything after
  (issues #247, #259).
* **Proxied to mr-hub** — what mr-hub is for: Jenkins/Harness CI status and log
  tails, diff-anchored inline comments, risk heuristics. These carry
  ``X-Gitlab-Url`` alongside the token so mr-hub knows which GitLab is meant.

GitLab and Harness API tokens are stored encrypted on-device
(:mod:`local_runtime.mr_hub.gitlab_pat_store` /
:mod:`local_runtime.mr_hub.harness_pat_store`) and injected as
``X-Gitlab-Token`` / ``X-Harness-Token`` on every upstream call — mr-hub
does not need Mongo for desktop token storage.

Upstream resolution (in priority order):
1. ``MR_HUB_PROXY_URL`` env var — direct mr-hub URL with locally minted mesh
   headers (local dev against ``npm run dev:mr-hub``).
2. ``{api-gateway}/mr-hub/*`` — session bearer auth; Kong validates the token
   and injects signed mesh actor headers before proxying to mr-hub.
"""

from __future__ import annotations

import os
from collections.abc import Awaitable
from typing import TYPE_CHECKING, Any
from urllib.parse import quote

import httpx2
import structlog
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from local_runtime.deps import AuthFacadeDep, SettingsDep
from local_runtime.mr_hub import gitlab_direct
from local_runtime.mr_hub.gitlab_pat_store import (
    GITLAB_TOKEN_HEADER,
    GITLAB_URL_HEADER,
    get_gitlab_pat_store,
    resolve_gitlab_url,
)
from local_runtime.mr_hub.harness_pat_store import (
    HARNESS_TOKEN_HEADER,
    get_harness_pat_store,
)
from local_runtime.network import errors as http_errors
from local_runtime.network.http import make_http_client
from cairnly_sdk.mcp.discovery import resolve_service_endpoint
from cairnly_sdk.mesh import MeshIdentity, CairnlyMeshClient

if TYPE_CHECKING:
    from local_runtime.settings import RuntimeSettings

logger = structlog.get_logger(__name__)

#: Connect fast, but allow GitLab time to assemble large diff/discussion bodies.
_GITLAB_TIMEOUT = httpx2.Timeout(10.0, read=30.0)

router = APIRouter(prefix="/api/mr-hub", tags=["mr-hub"])

_MR_HUB_URL_OVERRIDE = os.environ.get("MR_HUB_PROXY_URL")
_MR_HUB_GATEWAY_PREFIX = "/mr-hub"


def _mesh_client(settings: RuntimeSettings) -> CairnlyMeshClient:
    if not settings.cairnly_mesh_secret:
        raise HTTPException(
            status_code=503,
            detail="local-runtime misconfigured: CAIRNLY_MESH_SECRET must be set.",
        )
    return CairnlyMeshClient(
        service_name="local-runtime",
        secret=settings.cairnly_mesh_secret,
    )


def _identity_from_user(user: dict[str, Any] | None) -> MeshIdentity:
    if not user:
        raise HTTPException(status_code=401, detail="Sign in to use MR Hub.")
    user_id = user.get("user_id") or user.get("id") or user.get("sub") or ""
    if not user_id:
        raise HTTPException(status_code=401, detail="Auth session has no user id.")
    return MeshIdentity(
        actor_type="user",
        user_id=str(user_id),
        email=user.get("email"),
        name=user.get("name") or user.get("display_name"),
        roles=("user",),
    )


async def _gateway_base_url(settings: RuntimeSettings) -> str:
    if settings.api_gateway_url:
        return settings.api_gateway_url.rstrip("/")
    url = await resolve_service_endpoint("api-gateway")
    if not url:
        raise HTTPException(status_code=502, detail="api-gateway not discoverable")
    return url.rstrip("/")


async def _upstream_request(
    *,
    auth: AuthFacadeDep,
    settings: SettingsDep,
    method: str,
    path: str,
    params: dict[str, Any] | None = None,
    json_body: Any = None,
) -> tuple[str, dict[str, str]]:
    _ = params, json_body, method
    headers: dict[str, str] = {"Accept": "application/json"}

    gitlab_token = get_gitlab_pat_store().get_token()
    if gitlab_token:
        headers[GITLAB_TOKEN_HEADER] = gitlab_token
        # The instance that token was issued by. Without it mr-hub searched
        # whichever GitLab *it* was configured for, so a token minted on a
        # second instance connected here and then 401'd on every call
        # (issues #247, #259). mr-hub only honours instances its own config
        # allows, so this selects between them -- it cannot redirect mr-hub.
        gitlab_url = resolve_gitlab_url()
        if gitlab_url:
            headers[GITLAB_URL_HEADER] = gitlab_url.rstrip("/")
    harness_token = get_harness_pat_store().get_token()
    if harness_token:
        headers[HARNESS_TOKEN_HEADER] = harness_token

    if _MR_HUB_URL_OVERRIDE:
        base = _MR_HUB_URL_OVERRIDE.rstrip("/")
        user = await auth.get_authenticated_user()
        identity = _identity_from_user(user)
        headers.update(_mesh_client(settings).headers_for(actor=identity))
        return f"{base}{path}", headers

    gateway_path = f"{_MR_HUB_GATEWAY_PREFIX}{path.removeprefix('/api')}"
    url = f"{await _gateway_base_url(settings)}{gateway_path}"
    access_token = await auth.load_access_token()
    if not access_token:
        raise HTTPException(status_code=401, detail="Sign in to use MR Hub.")
    headers["Authorization"] = f"Bearer {access_token}"
    return url, headers


async def _forward(
    *,
    auth: AuthFacadeDep,
    settings: SettingsDep,
    method: str,
    path: str,
    params: dict[str, Any] | None = None,
    json_body: Any = None,
) -> JSONResponse:
    url, headers = await _upstream_request(
        auth=auth,
        settings=settings,
        method=method,
        path=path,
        params=params,
        json_body=json_body,
    )
    try:
        async with make_http_client(timeout=_GITLAB_TIMEOUT) as client:
            response = await client.request(
                method,
                url,
                headers=headers,
                params=params,
                json=json_body,
            )
    except http_errors.HTTPError as exc:
        logger.warning("mr-hub proxy network error", url=url, error=str(exc))
        return JSONResponse(
            status_code=502,
            content={"detail": f"mr-hub unreachable: {exc}"},
        )

    if response.content:
        try:
            payload = response.json()
        except ValueError:
            payload = {"detail": response.text}
    else:
        payload = None
    return JSONResponse(status_code=response.status_code, content=payload)


async def _local_gitlab(call: Awaitable[Any]) -> JSONResponse:
    """Serve an MR Hub route from this device instead of the cloud mr-hub.

    Plain GitLab reads and writes need nothing mr-hub has; routing them through
    it only added an instance mismatch no caller could see (#247, #259). Failures
    keep the shapes the proxy produced, so the renderer is unchanged: GitLab's
    own status for GitLab's own refusals, 412 when no PAT is stored yet.
    """

    try:
        payload = await call
    except gitlab_direct.GitLabNotConnected:
        return JSONResponse(status_code=412, content={"detail": "GitLab token not connected"})
    except gitlab_direct.GitLabError as exc:
        return JSONResponse(status_code=exc.status_code, content={"detail": exc.message})
    return JSONResponse(status_code=200, content=payload)


async def _gitlab_discussion_request(
    *,
    method: str,
    project_id: int,
    mr_iid: int,
    discussion_id: str,
    suffix: str = "",
    json_body: dict[str, Any] | None = None,
) -> JSONResponse:
    """Mutate a GitLab discussion with the PAT already stored on this device.

    Discussion mutations stay local so the Desktop does not depend on a newer
    hosted mr-hub deployment merely to reply to or resolve an existing thread.
    """

    token = get_gitlab_pat_store().get_token()
    if not token:
        return JSONResponse(
            status_code=412,
            content={"detail": "Connect GitLab before updating review feedback."},
        )

    encoded_discussion_id = quote(discussion_id, safe="")
    url = (
        f"{resolve_gitlab_url().rstrip('/')}/api/v4/projects/{int(project_id)}"
        f"/merge_requests/{int(mr_iid)}/discussions/{encoded_discussion_id}{suffix}"
    )
    try:
        async with make_http_client(timeout=_GITLAB_TIMEOUT) as client:
            response = await client.request(
                method,
                url,
                headers={"Accept": "application/json", "PRIVATE-TOKEN": token},
                json=json_body,
            )
    except http_errors.HTTPError as exc:
        logger.warning(
            "gitlab discussion request failed",
            method=method,
            project_id=project_id,
            mr_iid=mr_iid,
            error=str(exc),
        )
        return JSONResponse(
            status_code=502,
            content={"detail": f"GitLab unreachable: {exc}"},
        )

    if response.content:
        try:
            payload = response.json()
        except ValueError:
            payload = {"detail": response.text}
    else:
        payload = None
    return JSONResponse(status_code=response.status_code, content=payload)


# --- GitLab token onboarding (local encrypted store) -------------------------


@router.get("/gitlab/status")
async def gitlab_status(auth: AuthFacadeDep, settings: SettingsDep) -> JSONResponse:
    _ = auth, settings
    return JSONResponse(
        {
            **get_gitlab_pat_store().status(),
            "gitlab_url": resolve_gitlab_url().rstrip("/"),
            # Which transport is actually serving MR Hub right now. Validating
            # the variable was not enough on its own: a correctly spelled
            # `glab` logged nothing, so the only way to confirm a rollout had
            # taken effect was to break `glab` and watch for a 502. The desktop
            # already reads this route, and on a packaged build the runtime's
            # environment comes from the Electron parent, where nobody can
            # check it by hand.
            "transport": gitlab_direct.transport(),
        }
    )


@router.post("/gitlab/token")
async def save_gitlab_token(
    request: Request,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> JSONResponse:
    body = await request.json()
    token = body.get("token") if isinstance(body, dict) else None
    gitlab_url = body.get("gitlab_url") if isinstance(body, dict) else None
    if not isinstance(token, str) or not token.strip():
        raise HTTPException(status_code=400, detail="token is required")
    if gitlab_url is not None and not isinstance(gitlab_url, str):
        raise HTTPException(status_code=400, detail="gitlab_url must be a string")

    user = await auth.get_authenticated_user()
    email = None
    if isinstance(user, dict):
        raw_email = user.get("email")
        email = raw_email if isinstance(raw_email, str) else None

    try:
        payload = await get_gitlab_pat_store().save_token(
            token,
            authenticated_user_email=email,
            gitlab_url=gitlab_url,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    _ = settings
    return JSONResponse(
        {
            **payload,
            "gitlab_url": resolve_gitlab_url().rstrip("/"),
        }
    )


@router.put("/gitlab/config")
async def update_gitlab_config(
    request: Request,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> JSONResponse:
    _ = auth, settings
    body = await request.json()
    gitlab_url = body.get("gitlab_url") if isinstance(body, dict) else None
    if not isinstance(gitlab_url, str) or not gitlab_url.strip():
        raise HTTPException(status_code=400, detail="gitlab_url is required")
    try:
        payload = await get_gitlab_pat_store().set_gitlab_url(gitlab_url)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return JSONResponse(payload)


@router.delete("/gitlab/token")
async def delete_gitlab_token(auth: AuthFacadeDep, settings: SettingsDep) -> JSONResponse:
    _ = auth, settings
    return JSONResponse(get_gitlab_pat_store().clear())


@router.get("/gitlab/token/raw")
async def gitlab_token_raw(auth: AuthFacadeDep, settings: SettingsDep) -> JSONResponse:
    """Loopback-only: hand the desktop the user's PAT so it can embed it in a
    temp MR checkout's push remote (lets the MR Hub agent push fixes)."""
    _ = auth, settings
    token = get_gitlab_pat_store().get_token()
    if not token:
        raise HTTPException(status_code=412, detail="GitLab token not connected")
    return JSONResponse({"token": token})


@router.get("/harness/token/raw")
async def harness_token_raw(auth: AuthFacadeDep, settings: SettingsDep) -> JSONResponse:
    """Loopback-only: hand the desktop the Harness token so it can sync it onto
    a remote (SSH) runtime before an MR agent chat starts there."""
    _ = auth, settings
    token = get_harness_pat_store().get_token()
    if not token:
        raise HTTPException(status_code=412, detail="Harness token not connected")
    return JSONResponse({"token": token})


# --- Harness token onboarding (local encrypted store) ------------------------


@router.get("/harness/status")
async def harness_status(auth: AuthFacadeDep, settings: SettingsDep) -> JSONResponse:
    _ = auth, settings
    return JSONResponse(get_harness_pat_store().status())


@router.post("/harness/token")
async def save_harness_token(
    request: Request,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> JSONResponse:
    _ = auth, settings
    body = await request.json()
    token = body.get("token") if isinstance(body, dict) else None
    if not isinstance(token, str) or not token.strip():
        raise HTTPException(status_code=400, detail="token is required")
    try:
        payload = await get_harness_pat_store().save_token(token)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return JSONResponse(payload)


@router.delete("/harness/token")
async def delete_harness_token(auth: AuthFacadeDep, settings: SettingsDep) -> JSONResponse:
    _ = auth, settings
    return JSONResponse(get_harness_pat_store().clear())


# --- MR review surface -------------------------------------------------------


@router.get("/mr/by-source")
async def find_mrs_by_source(
    source_project_path: str,
    source_branch: str,
    auth: AuthFacadeDep,
    settings: SettingsDep,
    state: str = "opened",
) -> JSONResponse:
    """Find exact MRs for a workspace origin + current branch.

    This intentionally calls GitLab directly with the on-device PAT: workspace
    resolution should not depend on the paginated MR Hub browse list.
    """

    _ = auth, settings
    project_path = source_project_path.strip().strip("/")
    branch = source_branch.strip()
    if not project_path or not branch:
        raise HTTPException(
            status_code=400,
            detail="source_project_path and source_branch are required",
        )
    token = get_gitlab_pat_store().get_token()
    if not token:
        raise HTTPException(status_code=412, detail="GitLab token not connected")

    base_url = resolve_gitlab_url().rstrip("/")
    headers = {"Accept": "application/json", "PRIVATE-TOKEN": token}
    try:
        async with make_http_client(timeout=_GITLAB_TIMEOUT) as client:
            project_response = await client.get(
                f"{base_url}/api/v4/projects/{quote(project_path, safe='')}",
                headers=headers,
            )
            if project_response.status_code >= 400:
                try:
                    error_payload = project_response.json()
                except ValueError:
                    error_payload = {"detail": project_response.text}
                return JSONResponse(
                    status_code=project_response.status_code,
                    content=error_payload,
                )
            project_payload = project_response.json()
            source_project_id = project_payload.get("id")
            response = await client.get(
                f"{base_url}/api/v4/merge_requests",
                headers=headers,
                params={
                    "scope": "all",
                    "state": state,
                    "source_branch": branch,
                    "per_page": 100,
                },
            )
    except http_errors.HTTPError as exc:
        logger.warning(
            "gitlab workspace mr lookup failed",
            project_path=project_path,
            branch=branch,
            error=str(exc),
        )
        return JSONResponse(
            status_code=502,
            content={"detail": f"GitLab unreachable: {exc}"},
        )

    if response.status_code >= 400:
        try:
            error_payload = response.json()
        except ValueError:
            error_payload = {"detail": response.text}
        return JSONResponse(status_code=response.status_code, content=error_payload)
    payload = response.json()
    items = [
        item
        for item in payload if isinstance(item, dict)
        and item.get("source_project_id") == source_project_id
    ] if isinstance(payload, list) else []
    items.sort(key=lambda item: str(item.get("updated_at") or ""), reverse=True)
    return JSONResponse({"items": items, "count": len(items)})


@router.get("/gitlab/project")
async def get_gitlab_project(
    project_path: str,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> JSONResponse:
    _ = auth, settings
    normalized = project_path.strip().strip("/")
    if not normalized:
        raise HTTPException(status_code=400, detail="project_path is required")
    token = get_gitlab_pat_store().get_token()
    if not token:
        raise HTTPException(status_code=412, detail="GitLab token not connected")
    url = (
        f"{resolve_gitlab_url().rstrip('/')}/api/v4/projects/"
        f"{quote(normalized, safe='')}"
    )
    try:
        async with make_http_client(timeout=_GITLAB_TIMEOUT) as client:
            response = await client.get(
                url,
                headers={"Accept": "application/json", "PRIVATE-TOKEN": token},
            )
    except http_errors.HTTPError as exc:
        return JSONResponse(status_code=502, content={"detail": f"GitLab unreachable: {exc}"})
    try:
        payload = response.json()
    except ValueError:
        payload = {"detail": response.text}
    return JSONResponse(status_code=response.status_code, content=payload)


@router.get("/gitlab/projects")
async def list_gitlab_projects(
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> JSONResponse:
    """List every active GitLab project available through the saved PAT.

    GitLab caps offset pagination at 50,000 projects. Fetching 100 projects per
    page keeps the response compact while ensuring the Add Project picker is
    not silently limited to GitLab's first page.
    """

    _ = auth, settings
    token = get_gitlab_pat_store().get_token()
    if not token:
        raise HTTPException(status_code=412, detail="GitLab token not connected")

    base_url = resolve_gitlab_url().rstrip("/")
    headers = {"Accept": "application/json", "PRIVATE-TOKEN": token}
    projects: list[dict[str, Any]] = []
    page = 1
    per_page = 100
    max_pages = 500
    try:
        async with make_http_client(timeout=_GITLAB_TIMEOUT) as client:
            while page <= max_pages:
                response = await client.get(
                    f"{base_url}/api/v4/projects",
                    headers=headers,
                    params={
                        "membership": "true",
                        "archived": "false",
                        "simple": "true",
                        "order_by": "last_activity_at",
                        "sort": "desc",
                        "per_page": per_page,
                        "page": page,
                    },
                )
                if response.status_code >= 400:
                    try:
                        error_payload = response.json()
                    except ValueError:
                        error_payload = {"detail": response.text}
                    return JSONResponse(
                        status_code=response.status_code,
                        content=error_payload,
                    )
                payload = response.json()
                if not isinstance(payload, list):
                    return JSONResponse(
                        status_code=502,
                        content={"detail": "GitLab returned an invalid projects response"},
                    )
                projects.extend(item for item in payload if isinstance(item, dict))
                if len(payload) < per_page:
                    break
                page += 1
    except http_errors.HTTPError as exc:
        logger.warning("gitlab project listing failed", error=str(exc))
        return JSONResponse(
            status_code=502,
            content={"detail": f"GitLab unreachable: {exc}"},
        )

    return JSONResponse({
        "items": projects,
        "count": len(projects),
        "truncated": page > max_pages,
    })


@router.post("/mr")
async def create_mr_for_workspace(
    request: Request,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> JSONResponse:
    """Create an MR with the same on-device PAT used by MR Hub."""

    _ = auth, settings
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="request body must be an object")
    source_project = str(body.get("source_project_path") or "").strip().strip("/")
    target_project = str(body.get("target_project_path") or source_project).strip().strip("/")
    source_branch = str(body.get("source_branch") or "").strip()
    target_branch = str(body.get("target_branch") or "").strip()
    title = str(body.get("title") or "").strip()
    if not all((source_project, target_project, source_branch, target_branch, title)):
        raise HTTPException(
            status_code=400,
            detail="source/target project, source/target branch, and title are required",
        )
    token = get_gitlab_pat_store().get_token()
    if not token:
        raise HTTPException(status_code=412, detail="GitLab token not connected")

    base_url = resolve_gitlab_url().rstrip("/")
    headers = {"Accept": "application/json", "PRIVATE-TOKEN": token}
    try:
        async with make_http_client(timeout=_GITLAB_TIMEOUT) as client:
            source_response = await client.get(
                f"{base_url}/api/v4/projects/{quote(source_project, safe='')}",
                headers=headers,
            )
            if source_response.status_code >= 400:
                return JSONResponse(
                    status_code=source_response.status_code,
                    content=source_response.json(),
                )
            source_payload = source_response.json()
            create_payload: dict[str, Any] = {
                "source_branch": source_branch,
                "target_branch": target_branch,
                "title": title,
                "description": str(body.get("description") or ""),
                "source_project_id": source_payload.get("id"),
            }
            if body.get("draft") is True and not title.lower().startswith("draft:"):
                create_payload["title"] = f"Draft: {title}"
            response = await client.post(
                f"{base_url}/api/v4/projects/{quote(target_project, safe='')}/merge_requests",
                headers=headers,
                json=create_payload,
            )
    except http_errors.HTTPError as exc:
        return JSONResponse(status_code=502, content={"detail": f"GitLab unreachable: {exc}"})
    try:
        payload = response.json()
    except ValueError:
        payload = {"detail": response.text}
    return JSONResponse(status_code=response.status_code, content=payload)


def _int_param(params: dict[str, str], name: str, default: int) -> int:
    try:
        return int(params.get(name, default))
    except (TypeError, ValueError):
        return default


@router.get("/mr/list")
async def list_mrs(
    request: Request,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> JSONResponse:
    """The MR browse/search list, read from the GitLab the user connected."""

    _ = auth, settings
    params = dict(request.query_params)
    scope = params.get("scope") or "assigned_to_me"
    search = (params.get("search") or "").strip() or None
    max_pages = _int_param(params, "max_pages", 1)
    # Browse All needs more than one page; search stays lean. Same rule mr-hub
    # applied, kept here so the two surfaces page identically.
    if max_pages <= 1 and not search and scope == "all":
        max_pages = 5
    elif max_pages <= 1 and search:
        max_pages = 2

    async def run() -> dict[str, Any]:
        result = await gitlab_direct.list_merge_requests(
            scope=scope,
            state=params.get("state") or "opened",
            per_page=_int_param(params, "per_page", 20),
            search=search,
            max_pages=max_pages,
        )
        items = result.get("items") or []
        return {
            "items": items,
            "count": len(items),
            "scope": scope,
            "state": params.get("state") or "opened",
            "search": search,
            "truncated": bool(result.get("truncated")),
            "pages_fetched": int(result.get("pages_fetched") or 0),
        }

    return await _local_gitlab(run())


@router.get("/mr/{project_id}/{mr_iid}")
async def get_mr(
    project_id: int,
    mr_iid: int,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> JSONResponse:
    _ = auth, settings
    return await _local_gitlab(gitlab_direct.get_merge_request(project_id, mr_iid))


@router.get("/mr/{project_id}/{mr_iid}/changes")
async def get_mr_changes(
    project_id: int,
    mr_iid: int,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> JSONResponse:
    _ = auth, settings
    return await _local_gitlab(
        gitlab_direct.request(
            "GET",
            f"/projects/{gitlab_direct.project_ref(project_id)}"
            f"/merge_requests/{mr_iid}/changes",
        )
    )


@router.get("/mr/{project_id}/{mr_iid}/discussions")
async def get_mr_discussions(
    project_id: int,
    mr_iid: int,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> JSONResponse:
    # Replying to and resolving a discussion were already local; reading them
    # was not, so the same thread could load from one GitLab and be answered on
    # another. Both ends are on-device now.
    _ = auth, settings

    async def run() -> dict[str, Any]:
        data = await gitlab_direct.request(
            "GET",
            f"/projects/{gitlab_direct.project_ref(project_id)}"
            f"/merge_requests/{mr_iid}/discussions",
            params={"per_page": 100},
        )
        items = data if isinstance(data, list) else []
        return {"items": items, "count": len(items)}

    return await _local_gitlab(run())


@router.post("/mr/{project_id}/{mr_iid}/discussions/{discussion_id}/reply")
async def reply_to_mr_discussion(
    project_id: int,
    mr_iid: int,
    discussion_id: str,
    request: Request,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> JSONResponse:
    body = await request.json()
    message = body.get("body") if isinstance(body, dict) else None
    if not isinstance(message, str) or not message.strip():
        raise HTTPException(status_code=400, detail="Reply body cannot be empty")
    _ = auth, settings
    reply = await _gitlab_discussion_request(
        method="POST",
        project_id=project_id,
        mr_iid=mr_iid,
        discussion_id=discussion_id,
        suffix="/notes",
        json_body={"body": message.strip()},
    )
    if reply.status_code >= 400 or body.get("resolve") is not True:
        return reply

    resolved = await _gitlab_discussion_request(
        method="PUT",
        project_id=project_id,
        mr_iid=mr_iid,
        discussion_id=discussion_id,
        json_body={"resolved": True},
    )
    return resolved if resolved.status_code >= 400 else reply


@router.put("/mr/{project_id}/{mr_iid}/discussions/{discussion_id}")
async def set_mr_discussion_resolved(
    project_id: int,
    mr_iid: int,
    discussion_id: str,
    request: Request,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> JSONResponse:
    body = await request.json()
    resolved = body.get("resolved") if isinstance(body, dict) else None
    if not isinstance(resolved, bool):
        raise HTTPException(status_code=400, detail="resolved must be a boolean")
    _ = auth, settings
    return await _gitlab_discussion_request(
        method="PUT",
        project_id=project_id,
        mr_iid=mr_iid,
        discussion_id=discussion_id,
        json_body={"resolved": resolved},
    )


@router.post("/mr/{project_id}/{mr_iid}/comments")
async def post_mr_comment(
    project_id: int,
    mr_iid: int,
    request: Request,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> JSONResponse:
    body = await request.json()
    message = body.get("body") if isinstance(body, dict) else None
    if not isinstance(message, str) or not message.strip():
        raise HTTPException(status_code=400, detail="Comment body cannot be empty")
    _ = auth, settings
    position = body.get("position") if isinstance(body, dict) else None
    mr_path = f"/projects/{gitlab_direct.project_ref(project_id)}/merge_requests/{mr_iid}"
    # A positioned note has to become a discussion, or GitLab drops the anchor
    # and the comment lands at the bottom of the MR instead of on the line.
    if isinstance(position, dict):
        call = gitlab_direct.request(
            "POST",
            f"{mr_path}/discussions",
            json_body={"body": message.strip(), "position": position},
        )
    else:
        call = gitlab_direct.request(
            "POST", f"{mr_path}/notes", json_body={"body": message.strip()}
        )
    return await _local_gitlab(call)


@router.post("/mr/{project_id}/{mr_iid}/comments/inline")
async def post_mr_inline_comment(
    project_id: int,
    mr_iid: int,
    request: Request,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> JSONResponse:
    body = await request.json()
    return await _forward(
        auth=auth,
        settings=settings,
        method="POST",
        path=f"/api/mr/{project_id}/{mr_iid}/comments/inline",
        json_body=body,
    )


@router.get("/mr/{project_id}/{mr_iid}/approvals")
async def get_mr_approvals(
    project_id: int,
    mr_iid: int,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> JSONResponse:
    _ = auth, settings
    return await _local_gitlab(
        gitlab_direct.request(
            "GET",
            f"/projects/{gitlab_direct.project_ref(project_id)}"
            f"/merge_requests/{mr_iid}/approvals",
        )
    )


@router.post("/mr/{project_id}/{mr_iid}/approve")
async def approve_mr(
    project_id: int,
    mr_iid: int,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> JSONResponse:
    _ = auth, settings
    return await _local_gitlab(
        gitlab_direct.request(
            "POST",
            f"/projects/{gitlab_direct.project_ref(project_id)}"
            f"/merge_requests/{mr_iid}/approve",
        )
    )


@router.post("/mr/{project_id}/{mr_iid}/unapprove")
async def unapprove_mr(
    project_id: int,
    mr_iid: int,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> JSONResponse:
    _ = auth, settings
    return await _local_gitlab(
        gitlab_direct.request(
            "POST",
            f"/projects/{gitlab_direct.project_ref(project_id)}"
            f"/merge_requests/{mr_iid}/unapprove",
        )
    )


@router.post("/mr/{project_id}/{mr_iid}/merge")
async def merge_mr(
    project_id: int,
    mr_iid: int,
    request: Request,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> JSONResponse:
    """Merge, or queue behind a running pipeline.

    ``sha`` is the head the reviewer believes they are merging; GitLab 409s when
    it no longer matches, which is the guard against merging work that landed
    after they last looked. Pass it through untouched.
    """

    body = await request.json() if await request.body() else {}
    if not isinstance(body, dict):
        body = {}
    payload: dict[str, Any] = {}
    for key in ("sha", "merge_commit_message"):
        if body.get(key):
            payload[key] = body[key]
    for key in ("squash", "should_remove_source_branch"):
        if body.get(key) is not None:
            payload[key] = bool(body[key])
    if body.get("merge_when_pipeline_succeeds"):
        payload["merge_when_pipeline_succeeds"] = True
    _ = auth, settings
    return await _local_gitlab(
        gitlab_direct.request(
            "PUT",
            f"/projects/{gitlab_direct.project_ref(project_id)}"
            f"/merge_requests/{mr_iid}/merge",
            json_body=payload or None,
        )
    )


@router.get("/mr/{project_id}/{mr_iid}/risk-hint")
async def get_mr_risk_hint(
    project_id: int,
    mr_iid: int,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> JSONResponse:
    return await _forward(
        auth=auth, settings=settings, method="GET", path=f"/api/mr/{project_id}/{mr_iid}/risk-hint"
    )


@router.get("/mr/{project_id}/{mr_iid}/pipeline-status")
async def get_mr_pipeline_status(
    project_id: int,
    mr_iid: int,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> JSONResponse:
    return await _forward(
        auth=auth,
        settings=settings,
        method="GET",
        path=f"/api/mr/{project_id}/{mr_iid}/pipeline-status",
    )
