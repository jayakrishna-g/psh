"""Workspace template application routes."""

from __future__ import annotations

import asyncio
import time
from pathlib import Path, PurePosixPath
from typing import TYPE_CHECKING
from urllib.parse import quote

import httpx2
from fastapi import APIRouter, HTTPException

from local_runtime.deps import GatewayProxyDep, SettingsDep
from local_runtime.network.http import make_http_client
from local_runtime.workspace_templates.bundled import (
    BUNDLED_GENERAL_TEMPLATE,
    can_use_bundled_general,
    read_bundled_general_files,
)
from local_runtime.workspace_templates.cache import (
    CachedWorkspaceTemplateCatalog,
    WorkspaceTemplateCache,
)
from local_runtime.workspace_templates.schema import (
    ApplyWorkspaceTemplateRequest,
    ApplyWorkspaceTemplateResponse,
    CachedWorkspaceTemplateSummary,
    WorkspaceTemplateCatalogPayload,
    WorkspaceTemplateListResponse,
    WorkspaceTemplateLocation,
    WorkspaceTemplateMetadata,
)

if TYPE_CHECKING:
    from local_runtime.settings import RuntimeSettings

router = APIRouter(prefix="/api/workspace-templates", tags=["workspace-templates"])

_WORKSPACE_CAIRNLY_DIR = ".cairnly"
_GITHUB_API = "https://api.github.com"
_TEMPLATE_CATALOG_TTL_SECONDS = 60 * 60
_TEMPLATE_CATALOG_WRITE_LOCK = asyncio.Lock()
_TEMPLATE_PAYLOAD_LOCKS: dict[str, asyncio.Lock] = {}


def _require_workspace_root(workspace_root: str) -> Path:
    if not workspace_root.strip():
        raise HTTPException(status_code=422, detail="workspace_root is required")
    root = Path(workspace_root).expanduser().resolve()
    if not root.exists() or not root.is_dir():
        raise HTTPException(status_code=404, detail=f"Workspace not found: {root}")
    return root


def _safe_relative_path(raw_path: str) -> PurePosixPath:
    path = PurePosixPath(raw_path)
    if path.is_absolute() or not path.parts or any(part in {"", ".", ".."} for part in path.parts):
        raise HTTPException(
            status_code=422,
            detail=f"Refusing unsafe workspace template path: {raw_path}",
        )
    return path


def _template_target(workspace_root: Path, relative_path: PurePosixPath) -> Path:
    base = (workspace_root / _WORKSPACE_CAIRNLY_DIR).resolve()
    target = (base / Path(*relative_path.parts)).resolve()
    try:
        target.relative_to(base)
    except ValueError as exc:
        raise HTTPException(
            status_code=422,
            detail=f"Workspace template path escapes .cairnly: {relative_path}",
        ) from exc
    return target


def _write_template_files(
    workspace_root: Path,
    files: list[tuple[PurePosixPath, bytes]],
) -> list[str]:
    written: list[str] = []
    for relative_path, content in files:
        target = _template_target(workspace_root, relative_path)
        target.parent.mkdir(parents=True, exist_ok=True)
        try:
            with target.open("xb") as handle:
                handle.write(content)
            written.append(str(target))
        except FileExistsError:
            continue
    return written


def _relative_to_template_root(root_path: PurePosixPath, file_path: str) -> PurePosixPath:
    raw = PurePosixPath(file_path)
    if raw.name == ".DS_Store":
        raise ValueError("ignored workspace template metadata file")
    try:
        relative = raw.relative_to(root_path)
    except ValueError as exc:
        raise HTTPException(
            status_code=422,
            detail=f"Workspace template file is outside template root: {file_path}",
        ) from exc
    return _safe_relative_path(relative.as_posix())


async def _download_file_location(
    location: WorkspaceTemplateLocation,
) -> list[tuple[PurePosixPath, bytes]]:
    root = Path(location.path).expanduser()
    if not root.is_absolute():
        root = Path.cwd() / root
    root = root.resolve()
    if not root.is_dir():
        raise HTTPException(
            status_code=404,
            detail=f"Workspace template location not found: {root}",
        )

    files: list[tuple[PurePosixPath, bytes]] = []
    for path in sorted(root.rglob("*")):
        if not path.is_file() or path.name == ".DS_Store":
            continue
        relative = _safe_relative_path(path.relative_to(root).as_posix())
        files.append((relative, path.read_bytes()))
    return files


def _gitlab_project_segment(project_id: str) -> str:
    return project_id if "%2f" in project_id.lower() else quote(project_id, safe="")


async def _download_gitlab_location(
    client: httpx2.AsyncClient,
    location: WorkspaceTemplateLocation,
    *,
    gitlab_pat: str,
) -> list[tuple[PurePosixPath, bytes]]:
    if not location.base_url or not location.project_id:
        raise HTTPException(
            status_code=422,
            detail="GitLab workspace template location is incomplete",
        )
    base_url = location.base_url.rstrip("/")
    project = _gitlab_project_segment(location.project_id)
    ref = location.ref or "master"
    root_path = PurePosixPath(location.path.strip("/"))
    headers = {"PRIVATE-TOKEN": gitlab_pat} if gitlab_pat.strip() else {}

    entries: list[dict] = []
    page = 1
    while True:
        response = await client.get(
            f"{base_url}/api/v4/projects/{project}/repository/tree",
            headers=headers,
            params={
                "path": root_path.as_posix(),
                "ref": ref,
                "recursive": "true",
                "per_page": "100",
                "page": str(page),
            },
        )
        if response.status_code != 200:
            raise HTTPException(
                status_code=502,
                detail=f"GitLab template tree download failed ({response.status_code})",
            )
        page_entries = response.json()
        if isinstance(page_entries, list):
            entries.extend(entry for entry in page_entries if isinstance(entry, dict))
        next_page = response.headers.get("X-Next-Page")
        if not next_page:
            break
        page = int(next_page)

    files: list[tuple[PurePosixPath, bytes]] = []
    for entry in entries:
        if entry.get("type") != "blob":
            continue
        file_path = entry.get("path")
        if not isinstance(file_path, str):
            continue
        try:
            relative = _relative_to_template_root(root_path, file_path)
        except ValueError:
            continue
        response = await client.get(
            (
                f"{base_url}/api/v4/projects/{project}/repository/files/"
                f"{quote(file_path, safe='')}/raw"
            ),
            headers=headers,
            params={"ref": ref},
        )
        if response.status_code != 200:
            raise HTTPException(
                status_code=502,
                detail=(
                    f"Workspace template file download failed for {file_path} "
                    f"({response.status_code})"
                ),
            )
        files.append((relative, response.content))
    return files


async def _download_github_dir(
    client: httpx2.AsyncClient,
    *,
    repo: str,
    root_path: PurePosixPath,
    path: str,
    ref: str | None,
) -> list[tuple[PurePosixPath, bytes]]:
    response = await client.get(
        f"{_GITHUB_API}/repos/{repo}/contents/{path}",
        params={"ref": ref} if ref else None,
    )
    if response.status_code != 200:
        raise HTTPException(
            status_code=502,
            detail=f"GitHub template download failed for {repo}:{path} ({response.status_code})",
        )
    body = response.json()
    entries = body if isinstance(body, list) else [body]
    files: list[tuple[PurePosixPath, bytes]] = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        kind = entry.get("type")
        item_path = entry.get("path")
        if not isinstance(item_path, str):
            continue
        if kind == "file":
            if PurePosixPath(item_path).name == ".DS_Store":
                continue
            download_url = entry.get("download_url")
            if not isinstance(download_url, str):
                raise HTTPException(
                    status_code=502,
                    detail=f"GitHub template file has no download URL: {item_path}",
                )
            file_response = await client.get(download_url)
            if file_response.status_code != 200:
                raise HTTPException(
                    status_code=502,
                    detail=(
                        f"Workspace template file download failed for {item_path} "
                        f"({file_response.status_code})"
                    ),
                )
            files.append((_relative_to_template_root(root_path, item_path), file_response.content))
        elif kind == "dir":
            files.extend(
                await _download_github_dir(
                    client,
                    repo=repo,
                    root_path=root_path,
                    path=item_path,
                    ref=ref,
                )
            )
    return files


async def _download_github_location(
    client: httpx2.AsyncClient,
    location: WorkspaceTemplateLocation,
) -> list[tuple[PurePosixPath, bytes]]:
    if not location.repo:
        raise HTTPException(
            status_code=422,
            detail="GitHub workspace template location is incomplete",
        )
    root_path = PurePosixPath(location.path.strip("/"))
    return await _download_github_dir(
        client,
        repo=location.repo,
        root_path=root_path,
        path=root_path.as_posix(),
        ref=location.ref,
    )


async def _download_template_location(
    location: WorkspaceTemplateLocation,
    settings: RuntimeSettings,
) -> list[tuple[PurePosixPath, bytes]]:
    if location.type == "file":
        return await _download_file_location(location)

    async with make_http_client(timeout=30.0) as client:
        if location.type == "gitlab":
            return await _download_gitlab_location(
                client,
                location,
                gitlab_pat=settings.gitlab_pat,
            )
        if location.type == "github":
            return await _download_github_location(client, location)

    raise HTTPException(status_code=422, detail=f"Unsupported template location: {location.type}")


def _template_cache(settings: RuntimeSettings) -> WorkspaceTemplateCache:
    return WorkspaceTemplateCache(settings.resolved_data_dir)


async def _fetch_template_catalog(gateway: GatewayProxyDep) -> list[WorkspaceTemplateMetadata]:
    payload = await gateway.request_json(
        method="GET",
        path="/v1/store/workspace-templates/exploration",
    )
    try:
        return WorkspaceTemplateCatalogPayload.model_validate(payload).items
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail="Workspace template catalog metadata is invalid",
        ) from exc


async def _fetch_template_metadata(
    gateway: GatewayProxyDep,
    category: str,
) -> WorkspaceTemplateMetadata:
    payload = await gateway.request_json(
        method="GET",
        path=f"/v1/store/workspace-templates/exploration/{quote(category, safe='')}",
    )
    try:
        return WorkspaceTemplateMetadata.model_validate(payload)
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail="Workspace template metadata is invalid",
        ) from exc


async def _ensure_template_cached(
    template: WorkspaceTemplateMetadata,
    cache: WorkspaceTemplateCache,
    settings: RuntimeSettings,
) -> None:
    lock_key = f"{cache.root.resolve()}\0{template.category}\0{template.version}"
    lock = _TEMPLATE_PAYLOAD_LOCKS.setdefault(lock_key, asyncio.Lock())
    async with lock:
        if await asyncio.to_thread(cache.has_snapshot, template):
            return

        if can_use_bundled_general(template):
            files = await asyncio.to_thread(read_bundled_general_files)
        else:
            files = await _download_template_location(template.location, settings)
        if not files:
            raise HTTPException(
                status_code=502,
                detail=f"Workspace template '{template.category}' contained no files",
            )
        await asyncio.to_thread(cache.store_snapshot, template, files)


async def _record_template_download(
    gateway: GatewayProxyDep,
    template: WorkspaceTemplateMetadata,
) -> None:
    try:
        await gateway.request_json(
            method="POST",
            path="/v1/store/downloads",
            json_body={
                "resource_type": "workspace_template",
                "resource_id": template.category,
                "source": "marketplace",
            },
        )
    except Exception:
        return


def _cached_summary(template: WorkspaceTemplateMetadata) -> CachedWorkspaceTemplateSummary:
    return CachedWorkspaceTemplateSummary(
        category=template.category,
        display_name=template.display_name,
        description=template.description,
        version=template.version,
    )


@router.get(
    "/exploration",
    response_model=WorkspaceTemplateListResponse,
    operation_id="list_cached_exploration_workspace_templates",
)
async def list_cached_exploration_workspace_templates(
    gateway: GatewayProxyDep,
    settings: SettingsDep,
    refresh: bool = False,
) -> WorkspaceTemplateListResponse:
    return await _list_cached_exploration_workspace_templates(
        gateway,
        settings,
        refresh=refresh,
    )


async def refresh_exploration_workspace_template_cache(
    gateway: GatewayProxyDep,
    settings: SettingsDep,
) -> WorkspaceTemplateListResponse:
    return await _list_cached_exploration_workspace_templates(
        gateway,
        settings,
        refresh=True,
    )


async def _list_cached_exploration_workspace_templates(
    gateway: GatewayProxyDep,
    settings: SettingsDep,
    *,
    refresh: bool,
) -> WorkspaceTemplateListResponse:
    cache = _template_cache(settings)
    await _ensure_template_cached(BUNDLED_GENERAL_TEMPLATE, cache, settings)
    cached_catalog = await asyncio.to_thread(cache.read_catalog)
    catalog = cached_catalog
    stale = False
    warnings: list[str] = []

    if (
        refresh
        or catalog is None
        or not catalog.complete
        or not catalog.is_fresh(_TEMPLATE_CATALOG_TTL_SECONDS)
    ):
        try:
            items = await _fetch_template_catalog(gateway)
            catalog = CachedWorkspaceTemplateCatalog(
                fetched_at=time.time(),
                complete=True,
                items=items,
            )
        except Exception:
            if cached_catalog is None:
                catalog = CachedWorkspaceTemplateCatalog(
                    fetched_at=time.time(),
                    complete=False,
                    items=[BUNDLED_GENERAL_TEMPLATE],
                )
            else:
                catalog = cached_catalog
            stale = True
            warnings.append("Showing cached workspace templates because Marketplace is unavailable.")

    catalog_items = list(catalog.items)
    if not any(template.category == BUNDLED_GENERAL_TEMPLATE.category for template in catalog_items):
        catalog_items.insert(0, BUNDLED_GENERAL_TEMPLATE)

    results = await asyncio.gather(
        *(
            _ensure_template_cached(template, cache, settings)
            for template in catalog_items
        ),
        return_exceptions=True,
    )
    ready_templates: list[WorkspaceTemplateMetadata] = []
    for template, result in zip(catalog_items, results, strict=True):
        if isinstance(result, BaseException):
            warnings.append(f"{template.display_name} could not be cached.")
            if template.category == BUNDLED_GENERAL_TEMPLATE.category:
                ready_templates.append(BUNDLED_GENERAL_TEMPLATE)
                warnings.append("Using the bundled General workspace template.")
            continue
        if await asyncio.to_thread(cache.has_snapshot, template):
            ready_templates.append(template)

    if catalog is not cached_catalog:
        async with _TEMPLATE_CATALOG_WRITE_LOCK:
            await asyncio.to_thread(cache.write_catalog, catalog)

    if not any(template.category == BUNDLED_GENERAL_TEMPLATE.category for template in ready_templates):
        ready_templates.insert(0, BUNDLED_GENERAL_TEMPLATE)
    ready = [_cached_summary(template) for template in ready_templates]
    return WorkspaceTemplateListResponse(
        items=ready,
        stale=stale,
        warning=" ".join(warnings) or None,
        fetched_at=catalog.fetched_at,
    )


@router.post(
    "/exploration/apply",
    response_model=ApplyWorkspaceTemplateResponse,
    operation_id="apply_exploration_workspace_template",
)
async def apply_exploration_workspace_template(
    body: ApplyWorkspaceTemplateRequest,
    gateway: GatewayProxyDep,
    settings: SettingsDep,
) -> ApplyWorkspaceTemplateResponse:
    category = body.category.strip()
    if not category:
        raise HTTPException(status_code=422, detail="category is required")

    cache = _template_cache(settings)
    await _ensure_template_cached(BUNDLED_GENERAL_TEMPLATE, cache, settings)
    catalog = await asyncio.to_thread(cache.read_catalog)
    template = next(
        (item for item in catalog.items if item.category == category),
        None,
    ) if catalog is not None else None

    should_refresh = template is None or (
        catalog is not None and not catalog.is_fresh(_TEMPLATE_CATALOG_TTL_SECONDS)
    )
    if should_refresh:
        cached_template = template
        try:
            refreshed_template = await _fetch_template_metadata(gateway, category)
            await _ensure_template_cached(refreshed_template, cache, settings)
        except Exception:
            if cached_template is None or not await asyncio.to_thread(
                cache.has_snapshot,
                cached_template,
            ):
                if category != BUNDLED_GENERAL_TEMPLATE.category:
                    raise
                template = BUNDLED_GENERAL_TEMPLATE
            else:
                template = cached_template
        else:
            template = refreshed_template
            async with _TEMPLATE_CATALOG_WRITE_LOCK:
                await asyncio.to_thread(cache.upsert_catalog_entry, template)

    if template is None:
        raise HTTPException(status_code=404, detail="Workspace template not found")
    try:
        await _ensure_template_cached(template, cache, settings)
    except Exception:
        if category != BUNDLED_GENERAL_TEMPLATE.category:
            raise
        template = BUNDLED_GENERAL_TEMPLATE
        await _ensure_template_cached(template, cache, settings)

    workspace_root = _require_workspace_root(body.workspace_root)
    files = await asyncio.to_thread(cache.read_snapshot_files, template)
    if not files:
        raise HTTPException(
            status_code=502,
            detail=f"Workspace template '{category}' cache is incomplete",
        )
    written = await asyncio.to_thread(_write_template_files, workspace_root, files)
    await _record_template_download(gateway, template)
    return ApplyWorkspaceTemplateResponse(files=written)
