"""The Store's public catalogs: skills from skills.sh, MCP servers from the
Official MCP Registry.

Both are public, unauthenticated APIs, called straight from this runtime.
Responses are kept in memory for a few minutes so paging back and forth, or
reopening the Store, doesn't spend skills.sh's per-IP rate limit.
"""

from __future__ import annotations

import re
import time
from typing import Any
from urllib.parse import urlparse

import httpx2
import structlog
from fastapi import HTTPException
from local_runtime.network.http import make_http_client

logger = structlog.get_logger(__name__)

SKILLS_SH_BASE_URL = "https://skills.sh"
MCP_REGISTRY_BASE_URL = "https://registry.modelcontextprotocol.io"
SKILLS_SH_VIEW = "all-time"
SKILLS_SH_MIN_QUERY = 2
CACHE_TTL_SECONDS = 5 * 60.0
_CACHE_MAX_ENTRIES = 256
_TIMEOUT_SECONDS = 15.0
_HEADERS = {"Accept": "application/json", "User-Agent": "cairnly-runtime/store"}

MCP_REGISTRY_SOURCE = "Official MCP Registry"
_SUPPORTED_PACKAGE_RUNTIMES = {"npm": "npx", "pypi": "uvx"}
_SUPPORTED_REMOTE_TRANSPORTS = {"streamable-http", "sse"}
_TEMPLATE_TOKEN = re.compile(r"\{([^{}]+)\}")
_GITHUB_REPO = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")

_cache: dict[str, tuple[float, Any]] = {}


def clear_cache() -> None:
    _cache.clear()


async def _get_json(base_url: str, path: str, params: dict[str, Any], *, service: str) -> Any:
    key = f"{base_url}{path}?{sorted(params.items())}"
    cached = _cache.get(key)
    if cached is not None and time.monotonic() - cached[0] < CACHE_TTL_SECONDS:
        return cached[1]
    try:
        async with make_http_client(timeout=_TIMEOUT_SECONDS, headers=_HEADERS, follow_redirects=True) as client:
            response = await client.get(f"{base_url}{path}", params=params)
    except httpx2.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"{service} is unreachable: {exc}") from exc
    if response.status_code == 429:
        retry_after = response.headers.get("Retry-After")
        raise HTTPException(
            status_code=429,
            detail=f"{service} is rate limiting requests. Try again {f'in {retry_after}s' if retry_after else 'shortly'}.",
        )
    if response.status_code != 200:
        raise HTTPException(status_code=502, detail=f"{service} request failed ({response.status_code}).")
    try:
        payload = response.json()
    except ValueError as exc:
        raise HTTPException(status_code=502, detail=f"{service} returned invalid JSON.") from exc
    if len(_cache) >= _CACHE_MAX_ENTRIES:
        _cache.pop(next(iter(_cache)))
    _cache[key] = (time.monotonic(), payload)
    return payload


def _text(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    value = value.strip()
    return value or None


# ── skills.sh ────────────────────────────────────────────────────────────────


def _store_skill(entry: Any) -> dict[str, Any] | None:
    """A skills.sh row as a Store skill. ``item_id`` is ``owner/repo/skill``,
    which the runtime installs straight from GitHub."""
    if not isinstance(entry, dict):
        return None
    source = _text(entry.get("source"))
    skill_id = _text(entry.get("skillId")) or _text(entry.get("name"))
    if not source or not skill_id:
        return None
    item_id = f"{source}/{skill_id}"
    installs = entry.get("installs")
    on_github = bool(_GITHUB_REPO.match(source))
    return {
        "catalog_id": f"skills.sh:{item_id}",
        "skill_id": item_id,
        "item_id": item_id,
        "display_name": _text(entry.get("name")) or skill_id,
        "author": source.split("/", 1)[0],
        "install_source": "community",
        "store_type": "community",
        "installs": installs if isinstance(installs, int) else None,
        "verified": entry.get("isOfficial") is True,
        "url": f"{SKILLS_SH_BASE_URL}/{item_id}",
        "installUrl": f"https://github.com/{source}" if on_github else None,
        "sourceType": "github" if on_github else None,
    }


async def list_skills(*, q: str, page: int, limit: int) -> dict[str, Any]:
    """One page of skills.sh: the all-time ranking, or search results.

    skills.sh pages the ranking itself (its own page size) and returns search
    results in one go, so ``limit`` applies to searches only.
    """
    query = q.strip()
    if query:
        if len(query) < SKILLS_SH_MIN_QUERY:
            return {"items": [], "page": 0, "total": 0, "has_more": False}
        payload = await _get_json(
            SKILLS_SH_BASE_URL, "/api/search", {"q": query, "limit": limit}, service="skills.sh"
        )
        has_more = False
        total = None
        page = 0
    else:
        payload = await _get_json(SKILLS_SH_BASE_URL, f"/api/skills/{SKILLS_SH_VIEW}/{page}", {}, service="skills.sh")
        has_more = isinstance(payload, dict) and payload.get("hasMore") is True
        total = payload.get("total") if isinstance(payload, dict) else None
    raw = payload.get("skills") if isinstance(payload, dict) else None
    items = [skill for entry in raw or [] if (skill := _store_skill(entry)) is not None]
    if total is None or not isinstance(total, int):
        total = len(items) if not has_more else None
    return {"items": items, "page": page, "total": total, "has_more": has_more, "source": "skills.sh"}


# ── Official MCP Registry ────────────────────────────────────────────────────


def _input_field(
    definition: dict[str, Any],
    *,
    field_id: str,
    label: str,
    force_required: bool = False,
) -> dict[str, Any]:
    choices = definition.get("choices")
    return {
        "id": field_id,
        "label": label,
        "description": _text(definition.get("description")),
        "required": force_required or bool(definition.get("isRequired")),
        "secret": bool(definition.get("isSecret")),
        "default": str(definition["default"]) if definition.get("default") is not None else None,
        "placeholder": _text(definition.get("placeholder")),
        "format": _text(definition.get("format")) or "string",
        "choices": [str(choice) for choice in choices] if isinstance(choices, list) else [],
    }


def _input_template(
    definition: dict[str, Any],
    *,
    field_prefix: str,
    label: str,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """An MCP ``InputWithVariables`` as a template plus the fields that fill it."""
    value = definition.get("value")
    if value is None:
        field = _input_field(definition, field_id=field_prefix, label=label)
        return {"template": "{value}", "field_bindings": {"value": field_prefix}}, [field]

    template = str(value)
    fields: list[dict[str, Any]] = []
    bindings: dict[str, str] = {}
    variables = definition.get("variables")
    if isinstance(variables, dict):
        for token, raw_input in variables.items():
            if not isinstance(raw_input, dict):
                continue
            if raw_input.get("value") is not None:
                template = template.replace(f"{{{token}}}", str(raw_input["value"]))
                continue
            field_id = f"{field_prefix}:{token}"
            fields.append(
                _input_field(
                    raw_input,
                    field_id=field_id,
                    label=_text(raw_input.get("description")) or str(token).replace("_", " ").title(),
                )
            )
            bindings[str(token)] = field_id
    return {"template": template, "field_bindings": bindings}, fields


def _argument(raw: Any, *, field_prefix: str) -> tuple[dict[str, Any] | None, list[dict[str, Any]]]:
    if not isinstance(raw, dict):
        return None, []
    argument_type = _text(raw.get("type"))
    if argument_type not in {"named", "positional"}:
        return None, []
    name = _text(raw.get("name"))
    if argument_type == "named" and not name:
        return None, []
    if name and not name.startswith("-"):
        name = f"--{name}"
    label = _text(raw.get("description")) or name or _text(raw.get("valueHint")) or "Argument"
    template, fields = _input_template(raw, field_prefix=field_prefix, label=label)
    return {"type": argument_type, "name": name, **template}, fields


def _environment_variable(raw: Any, *, field_prefix: str) -> tuple[dict[str, Any] | None, list[dict[str, Any]]]:
    if not isinstance(raw, dict):
        return None, []
    name = _text(raw.get("name"))
    if not name:
        return None, []
    template, fields = _input_template(raw, field_prefix=field_prefix, label=name)
    return {"name": name, **template}, fields


def _remote_recipe(remotes: Any) -> dict[str, Any] | None:
    if not isinstance(remotes, list):
        return None
    ordered = sorted(
        (remote for remote in remotes if isinstance(remote, dict)),
        key=lambda remote: 0 if remote.get("type") == "streamable-http" else 1,
    )
    for remote in ordered:
        transport = _text(remote.get("type"))
        url = _text(remote.get("url"))
        if transport not in _SUPPORTED_REMOTE_TRANSPORTS or not url:
            continue
        if remote.get("headers"):
            # The MCP config has nowhere to keep per-server headers yet.
            continue
        parsed = urlparse(url)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            continue
        variables = remote.get("variables")
        fields: list[dict[str, Any]] = []
        bindings: dict[str, str] = {}
        rendered = url
        supported = True
        for token in sorted(set(_TEMPLATE_TOKEN.findall(url))):
            raw_input = variables.get(token) if isinstance(variables, dict) else None
            if not isinstance(raw_input, dict):
                supported = False
                break
            if raw_input.get("value") is not None:
                rendered = rendered.replace(f"{{{token}}}", str(raw_input["value"]))
                continue
            field_id = f"url:{token}"
            fields.append(
                _input_field(
                    raw_input,
                    field_id=field_id,
                    label=_text(raw_input.get("description")) or token.replace("_", " ").title(),
                    force_required=True,
                )
            )
            bindings[token] = field_id
        if not supported:
            continue
        return {
            "kind": "remote",
            "transport": transport,
            "url": {"template": rendered, "field_bindings": bindings},
            "fields": fields,
        }
    return None


def _package_spec(registry_type: str, identifier: str, version: str | None) -> str:
    if not version:
        return identifier
    return f"{identifier}@{version}" if registry_type == "npm" else f"{identifier}=={version}"


def _package_recipe(packages: Any) -> dict[str, Any] | None:
    if not isinstance(packages, list):
        return None
    for index, package in enumerate(packages):
        if not isinstance(package, dict):
            continue
        transport = package.get("transport")
        if not isinstance(transport, dict) or transport.get("type") != "stdio":
            continue
        registry_type = (_text(package.get("registryType")) or "").lower()
        command = _SUPPORTED_PACKAGE_RUNTIMES.get(registry_type)
        identifier = _text(package.get("identifier"))
        runtime_hint = _text(package.get("runtimeHint"))
        if not command or not identifier or (runtime_hint and runtime_hint != command):
            continue

        fields: list[dict[str, Any]] = []
        runtime_arguments: list[dict[str, Any]] = []
        for arg_index, raw in enumerate(package.get("runtimeArguments") or []):
            argument, argument_fields = _argument(raw, field_prefix=f"package:{index}:runtime:{arg_index}")
            if argument:
                runtime_arguments.append(argument)
                fields.extend(argument_fields)
        if command == "npx" and not any(argument.get("template") == "-y" for argument in runtime_arguments):
            runtime_arguments.insert(0, {"type": "positional", "name": None, "template": "-y", "field_bindings": {}})

        package_arguments: list[dict[str, Any]] = []
        for arg_index, raw in enumerate(package.get("packageArguments") or []):
            argument, argument_fields = _argument(raw, field_prefix=f"package:{index}:argument:{arg_index}")
            if argument:
                package_arguments.append(argument)
                fields.extend(argument_fields)

        environment: list[dict[str, Any]] = []
        for env_index, raw in enumerate(package.get("environmentVariables") or []):
            variable, variable_fields = _environment_variable(raw, field_prefix=f"package:{index}:env:{env_index}")
            if variable:
                environment.append(variable)
                fields.extend(variable_fields)

        return {
            "kind": "package",
            "transport": "stdio",
            "command": command,
            "package": _package_spec(registry_type, identifier, _text(package.get("version"))),
            "runtime_arguments": runtime_arguments,
            "package_arguments": package_arguments,
            "environment": environment,
            "fields": fields,
        }
    return None


def _publisher(server: dict[str, Any]) -> str | None:
    repository = server.get("repository")
    url = _text(repository.get("url")) if isinstance(repository, dict) else None
    if url:
        path = urlparse(url).path.strip("/")
        if path:
            return path.split("/", 1)[0]
    namespace = (_text(server.get("name")) or "").split("/", 1)[0]
    if namespace.startswith("io.github."):
        return namespace.removeprefix("io.github.")
    return namespace or None


def registry_server(entry: Any) -> dict[str, Any] | None:
    """A Registry entry as a Store MCP server with an install recipe, or
    ``installable: False`` and the reason when we can't install it."""
    if not isinstance(entry, dict) or not isinstance(entry.get("server"), dict):
        return None
    server = entry["server"]
    name = _text(server.get("name"))
    description = _text(server.get("description"))
    if not name or not description:
        return None
    metadata = entry.get("_meta")
    official = metadata.get("io.modelcontextprotocol.registry/official", {}) if isinstance(metadata, dict) else {}
    if not isinstance(official, dict):
        official = {}
    status = _text(official.get("status")) or "active"
    recipe = None
    if status == "active":
        recipe = _remote_recipe(server.get("remotes")) or _package_recipe(server.get("packages"))

    repository = server.get("repository")
    title = _text(server.get("title")) or name.split("/", 1)[-1].replace("-", " ").replace("_", " ").title()
    url_template = recipe.get("url") if recipe and recipe["kind"] == "remote" else None
    url = url_template.get("template") if isinstance(url_template, dict) else None
    if status != "active":
        unavailable_reason = f"This registry entry is {status}."
    elif recipe is None:
        unavailable_reason = (
            "This server doesn't publish a remote endpoint without custom headers, "
            "or an npm/PyPI package that runs over stdio."
        )
    else:
        unavailable_reason = None
    return {
        "id": f"registry:{name}",
        "server_id": name,
        "registry_name": name,
        "name": name,
        "display_name": title,
        "description": description,
        "version": _text(server.get("version")),
        "author": _publisher(server),
        "source": "mcp-registry",
        "registry_source": MCP_REGISTRY_SOURCE,
        "registry_status": status,
        "transport": recipe.get("transport") if recipe else None,
        "command": recipe.get("command") if recipe and recipe["kind"] == "package" else None,
        "url": url,
        "endpoint_url": url,
        "repository_url": _text(repository.get("url")) if isinstance(repository, dict) else None,
        "website_url": _text(server.get("websiteUrl")),
        "published_at": _text(official.get("publishedAt")),
        "updated_at": _text(official.get("updatedAt")),
        "installable": recipe is not None,
        "install_recipe": recipe,
        "unavailable_reason": unavailable_reason,
        "is_official": False,
    }


async def list_mcp_servers(*, q: str, cursor: str | None, limit: int) -> dict[str, Any]:
    """One page of the Official MCP Registry (latest versions only)."""
    params: dict[str, Any] = {"limit": limit, "version": "latest"}
    if q.strip():
        params["search"] = q.strip()
    if cursor:
        params["cursor"] = cursor
    payload = await _get_json(MCP_REGISTRY_BASE_URL, "/v0.1/servers", params, service="The MCP Registry")
    raw = payload.get("servers") if isinstance(payload, dict) else None
    items = [server for entry in raw or [] if (server := registry_server(entry)) is not None]
    metadata = payload.get("metadata") if isinstance(payload, dict) else None
    next_cursor = _text(metadata.get("nextCursor")) if isinstance(metadata, dict) else None
    return {
        "items": items,
        "cursor": next_cursor,
        "has_more": bool(next_cursor),
        "total": None,
        "source": "registry.modelcontextprotocol.io",
    }
