from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Iterable
from typing import TYPE_CHECKING, Any, Protocol

import httpx2
import structlog
from openai import AsyncOpenAI
from pydantic_ai.profiles import DEFAULT_PROFILE, ModelProfile, merge_profile
from pydantic_ai.profiles.openai import OpenAIModelProfile
from pydantic_ai.providers.openai import OpenAIProvider

from local_runtime.auth.facade import AuthFacade
from local_runtime.gateway.auth import RuntimeBearerAuth
from local_runtime.gateway.llm import StreamingOpenAIChatModel, make_gateway_http_client
from local_runtime.gateway.request_delta import GatewayDeltaPolicy
from local_runtime.gateway.request_gzip import GatewayGzipPolicy
from local_runtime.network.http import make_http_client

from .pricing import ModelMetadataMap, resolve_context_length, resolve_pricing

if TYPE_CHECKING:
    from pydantic_ai.models.anthropic import AnthropicModel
    from pydantic_ai.models.google import GoogleModel
from .schemas import (
    DiscoveredLlmModel,
    LlmModelConfig,
    LlmProviderConfig,
    ProviderKind,
    ProviderPreset,
    normalize_non_empty,
)

logger = structlog.get_logger(__name__)

#: Model-discovery GETs: a provider catalog is small, but some paginate slowly.
_DISCOVERY_TIMEOUT = httpx2.Timeout(10.0, read=30.0)

MODEL_DISCOVERY_PAGE_LIMIT = 100

PriceMap = ModelMetadataMap | None
HttpClientFactory = Callable[[str], httpx2.AsyncClient]
GatewayCatalogModels = Callable[..., Awaitable[list[dict[str, Any]]]]


def _openai_profile(model: LlmModelConfig) -> Callable[[ModelProfile], ModelProfile]:
    """Build the per-model OpenAI-compatible request profile.

    It replaces the provider's per-model-name profile rather than layering on
    it, as ``profile=`` did in pydantic-ai 1.x. pydantic-ai 2 merges a dict
    profile on top of ``OpenAIProvider``'s, which judges a model by its name
    alone: every gateway or OpenAI-compatible model would get OpenAI's JSON
    schema transformer and strict tool definitions, and a ``gpt-5``-like name
    reasoning settings, whichever model actually serves it. The callable form
    keeps the request shape these endpoints were tuned on.
    """
    settings = OpenAIModelProfile(
        openai_chat_supports_document_input=model.supports_document_input,
        openai_chat_supports_multiple_system_messages=(
            model.supports_multiple_system_messages
        ),
    )

    def resolve(_provider_profile: ModelProfile) -> ModelProfile:
        return merge_profile(DEFAULT_PROFILE, settings)

    return resolve


class LlmProviderClient(Protocol):
    """Internal adapter boundary for provider-specific LLM behavior."""

    def build_model(
        self,
        provider: LlmProviderConfig,
        model: LlmModelConfig,
        preset: ProviderPreset,
    ) -> Any: ...

    async def discover_models(
        self,
        provider: LlmProviderConfig,
        preset: ProviderPreset,
        price_map: PriceMap,
    ) -> list[DiscoveredLlmModel]: ...

    async def aclose(self) -> None: ...


def join_url(base_url: str, path: str) -> str:
    return f"{base_url.rstrip('/')}/{path.lstrip('/')}"


def effective_base_url(
    provider: LlmProviderConfig,
    *,
    preset: ProviderPreset,
) -> str | None:
    return provider.base_url or preset.base_url


_CONTEXT_LENGTH_KEYS = {
    "contextlength",
    "contextwindow",
    "maxinputtokens",
    "inputtokenlimit",
    # Retained for existing OpenAI-compatible providers that use max_tokens for
    # their total model limit rather than the response-output limit.
    "maxtokens",
}


def _normalized_metadata_key(key: str) -> str:
    return "".join(character for character in key.lower() if character.isalnum())


def _positive_int(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    try:
        number = int(value)
    except (TypeError, ValueError):
        return None
    return number if number > 0 else None


def context_length(model: dict[str, Any]) -> int | None:
    """Find context metadata in common provider payload shapes.

    Provider APIs use both flat camel/snake-case fields and nested metadata
    (for example Ollama's ``model_info.<architecture>.context_length``). Walk
    nested JSON containers so compatible providers can expose richer metadata
    without needing a provider-specific hard-coded model table.
    """

    pending: list[Any] = [model]
    while pending:
        current = pending.pop(0)
        if isinstance(current, dict):
            for key, value in current.items():
                normalized_key = _normalized_metadata_key(str(key).rsplit(".", 1)[-1])
                if normalized_key in _CONTEXT_LENGTH_KEYS:
                    result = _positive_int(value)
                    if result is not None:
                        return result
            pending.extend(current.values())
        elif isinstance(current, list):
            pending.extend(current)
    return None


def discovered_context_length(
    provider_kind: ProviderKind,
    model_name: str,
    model: dict[str, Any],
    metadata_map: ModelMetadataMap | None,
) -> int | None:
    """Prefer live provider metadata, then the Marketplace model snapshot."""

    return context_length(model) or resolve_context_length(
        provider_kind,
        model_name,
        metadata_map=metadata_map,
    )


# Upstream error text is echoed back to the user, so it is length-capped and
# stripped of newlines — some providers return multi-KB HTML or stack traces.
PROVIDER_ERROR_DETAIL_LIMIT = 300

# Keys providers use for the human-readable failure reason, in priority order.
# OpenAI/Groq/DeepSeek/etc nest under "error"; Ollama and some proxies put a
# bare "error"/"message"; FastAPI-based servers use "detail".
_PROVIDER_ERROR_KEYS = ("message", "msg", "detail", "description", "error")


def _redact_secret(text: str, secret: str | None) -> str:
    """Blank out the provider's API key if it is echoed back in an error."""

    if not secret or len(secret) < 8:
        return text
    return text.replace(secret, "[redacted]")


def _clean_detail(value: str, *, api_key: str | None) -> str | None:
    collapsed = " ".join(value.split())
    if not collapsed:
        return None
    collapsed = _redact_secret(collapsed, api_key)
    if len(collapsed) > PROVIDER_ERROR_DETAIL_LIMIT:
        collapsed = collapsed[:PROVIDER_ERROR_DETAIL_LIMIT].rstrip() + "…"
    return collapsed


def _extract_error_detail(payload: Any, *, api_key: str | None) -> str | None:
    """Pull the human-readable reason out of a provider error body.

    Handles the common shapes without guessing: ``{"error": {"message": ...}}``,
    ``{"error": "..."}``, ``{"message": ...}``, ``{"detail": ...}``. Returns
    ``None`` when nothing recognizable is present so the caller can fall back
    to a status-only message rather than dumping the raw body.
    """

    if isinstance(payload, str):
        return _clean_detail(payload, api_key=api_key)
    if not isinstance(payload, dict):
        return None
    for key in _PROVIDER_ERROR_KEYS:
        if key not in payload:
            continue
        value = payload[key]
        if isinstance(value, str):
            detail = _clean_detail(value, api_key=api_key)
            if detail:
                return detail
        elif isinstance(value, dict):
            nested = _extract_error_detail(value, api_key=api_key)
            if nested:
                return nested
    return None


def provider_error_detail(response: httpx2.Response, *, api_key: str | None) -> str | None:
    """Best-effort reason string from an error response body.

    Never raises, and never returns the raw body — a provider that answers with
    HTML or a stack trace yields ``None`` instead of pasting it into the UI.
    """

    try:
        payload = response.json()
    except Exception:  # any parse failure means "no detail"
        return None
    return _extract_error_detail(payload, api_key=api_key)


PROVIDER_TIMEOUT_MESSAGE = (
    "The provider did not respond in time. Check that the server is reachable, "
    "then try again."
)


# Plain-language equivalents for httpx2 transport failures. The exception class
# name alone ("ConnectError") means nothing to someone typing in a Base URL.
_TRANSPORT_ERROR_MESSAGES: dict[type[Exception], str] = {
    httpx2.ConnectTimeout: "the server took too long to accept the connection",
    httpx2.ReadTimeout: "the server accepted the connection but sent no response in time",
    httpx2.WriteTimeout: "the connection timed out while sending the request",
    httpx2.PoolTimeout: "the connection pool timed out",
    httpx2.ConnectError: "check the Base URL and that the server is running",
    httpx2.ReadError: "the connection dropped while reading the response",
    httpx2.WriteError: "the connection dropped while sending the request",
    httpx2.RemoteProtocolError: "the server sent a malformed HTTP response",
    httpx2.TooManyRedirects: "the server redirected too many times",
    httpx2.UnsupportedProtocol: "the Base URL must start with http:// or https://",
    httpx2.InvalidURL: "the Base URL is not a valid URL",
}


# ``InvalidURL`` derives straight from ``Exception``, not ``RequestError``, so
# it has to be named alongside it everywhere transport failures are handled.
_TRANSPORT_ERROR_TYPES = (httpx2.RequestError, httpx2.InvalidURL)


def _transport_error_message(exc: Exception) -> str:
    for exc_type, description in _TRANSPORT_ERROR_MESSAGES.items():
        if isinstance(exc, exc_type):
            return description
    return "the request could not be completed"


def error_code(exc: Exception) -> str:
    """Machine-readable classification for a provider failure.

    Mirrors the ``upstream_*`` vocabulary the runtime already uses in
    ``local_runtime.errors`` so clients can branch on the cause instead of
    pattern-matching prose.
    """

    if isinstance(exc, httpx2.HTTPStatusError):
        status = exc.response.status_code
        if status == 401:
            return "upstream_unauthorized"
        if status == 403:
            return "upstream_forbidden"
        if status == 404:
            return "upstream_not_found"
        if status == 408:
            return "upstream_timeout"
        if status == 429:
            return "upstream_rate_limited"
        if status >= 500:
            return "upstream_unavailable"
        return "upstream_error"
    if isinstance(exc, httpx2.TimeoutException):
        return "upstream_timeout"
    if isinstance(exc, (httpx2.UnsupportedProtocol, httpx2.InvalidURL)):
        return "upstream_invalid_url"
    if isinstance(exc, _TRANSPORT_ERROR_TYPES):
        return "upstream_unreachable"
    if isinstance(exc, ValueError):
        # json.JSONDecodeError subclasses ValueError.
        return "upstream_invalid_response"
    return "upstream_error"


def provider_failure_context(exc: Exception, *, api_key: str | None = None) -> dict[str, Any]:
    """Structured facts behind a failure, for clients that localize their own copy.

    ``redacted_error`` bakes these into an English sentence; the desktop
    renderer instead rebuilds the sentence in the user's language from the
    error ``code`` plus these fields. ``provider_detail`` stays verbatim (it is
    the provider's own wording and cannot be translated), with the API key
    redacted the same way it is for the English message.
    """

    context: dict[str, Any] = {}
    if isinstance(exc, httpx2.HTTPStatusError):
        context["upstream_status"] = exc.response.status_code
        detail = provider_error_detail(exc.response, api_key=api_key)
        if detail:
            context["provider_detail"] = detail
    return context


def redacted_error(exc: Exception, *, api_key: str | None = None) -> str:
    """User-facing description of a provider failure.

    Never interpolates the request URL or the raw exception text for HTTP and
    transport errors: httpx2 renders the full URL into those strings, and
    providers such as Gemini carry the API key in the query string, so
    ``str(exc)`` would leak the key into logs and the UI. Any detail lifted
    from the response body has the key redacted out of it as well.
    """

    if isinstance(exc, httpx2.HTTPStatusError):
        status = exc.response.status_code
        detail = provider_error_detail(exc.response, api_key=api_key)
        hint = _status_hint(status)
        # 4xx is the provider refusing us; 5xx is the provider itself failing.
        lead = "Provider request failed" if status >= 500 else "Provider rejected the request"
        parts = [f"{lead} (HTTP {status})."]
        if hint:
            parts.append(f" {hint}")
        # The provider's own words go last: localized clients rebuild this
        # sentence from `code` + context, and a trailing clause is the only
        # position that survives translation into every language.
        if detail:
            parts.append(f" Provider said: {detail}")
        return "".join(parts)
    if isinstance(exc, httpx2.TimeoutException):
        return PROVIDER_TIMEOUT_MESSAGE
    if isinstance(exc, _TRANSPORT_ERROR_TYPES):
        return f"Could not reach the provider — {_transport_error_message(exc)}."
    if isinstance(exc, ValueError):
        return (
            "The provider returned a response that is not valid JSON. "
            "Check that the Base URL points at an OpenAI-compatible API "
            "(it usually ends in /v1)."
        )
    return "The provider request failed for an unexpected reason."


def _status_hint(status: int) -> str | None:
    """Actionable next step for the statuses users actually hit."""

    if status == 401:
        return "Check that the API key is correct and has not expired."
    if status == 403:
        return "The key is valid but not permitted to list models."
    if status == 404:
        return "Check the Base URL — it usually ends in /v1."
    if status == 429:
        return "The provider is rate limiting this key; try again shortly."
    if status >= 500:
        return "This is a problem on the provider's side, not with your settings."
    return None


def _response_models(payload: Any, key: str = "data") -> list[dict[str, Any]]:
    if not isinstance(payload, dict):
        return []
    models = payload.get(key, [])
    return [model for model in models if isinstance(model, dict)]


def _pagination_containers(payload: Any) -> Iterable[dict[str, Any]]:
    if not isinstance(payload, dict):
        return []
    containers = [payload]
    for key in ("pagination", "meta", "links"):
        value = payload.get(key)
        if isinstance(value, dict):
            containers.append(value)
    return containers


def _next_page_request_from_value(
    value: Any,
    *,
    base_url: str,
    current_url: str,
    cursor_param: str,
) -> tuple[str, dict[str, str] | None] | None:
    cursor = normalize_non_empty(value if isinstance(value, str) else None)
    if cursor is None:
        return None
    if cursor.startswith(("http://", "https://")):
        return cursor, None
    if cursor.startswith("/"):
        return join_url(base_url, cursor), None
    return current_url, {cursor_param: cursor}


def _next_openai_models_page_request(
    payload: Any,
    page_models: list[dict[str, Any]],
    *,
    base_url: str,
    current_url: str,
    link_next_url: str | None = None,
) -> tuple[str, dict[str, str] | None] | None:
    next_from_link = _next_page_request_from_value(
        link_next_url,
        base_url=base_url,
        current_url=current_url,
        cursor_param="after",
    )
    if next_from_link is not None:
        return next_from_link

    for container in _pagination_containers(payload):
        for key in ("next", "next_url", "nextUrl"):
            next_request = _next_page_request_from_value(
                container.get(key),
                base_url=base_url,
                current_url=current_url,
                cursor_param="after",
            )
            if next_request is not None:
                return next_request
        for key in (
            "next_cursor",
            "nextCursor",
            "next_page_cursor",
            "nextPageCursor",
            "next_page_token",
            "nextPageToken",
        ):
            next_request = _next_page_request_from_value(
                container.get(key),
                base_url=base_url,
                current_url=current_url,
                cursor_param="after",
            )
            if next_request is not None:
                return next_request

    if isinstance(payload, dict) and payload.get("has_more") is True:
        last_id = normalize_non_empty(
            payload.get("last_id") if isinstance(payload.get("last_id"), str) else None
        )
        if last_id is None and page_models:
            last_model_id = page_models[-1].get("id")
            last_id = normalize_non_empty(last_model_id if isinstance(last_model_id, str) else None)
        if last_id is not None:
            return current_url, {"after": last_id}
    return None


class CairnlyGatewayLlmClient:
    """Gateway-backed provider adapter for runtime-managed Fuayo models."""

    def __init__(
        self,
        *,
        gateway_url: str,
        auth: AuthFacade,
        catalog_models: GatewayCatalogModels,
        compression: GatewayGzipPolicy | None = None,
        delta: GatewayDeltaPolicy | None = None,
    ) -> None:
        self.gateway_url = gateway_url
        self._catalog_models = catalog_models
        self._http_client = make_gateway_http_client(
            auth=RuntimeBearerAuth(auth),
            gateway_url=gateway_url,
            compression=compression,
            delta=delta,
        )
        self._provider = OpenAIProvider(
            openai_client=AsyncOpenAI(
                base_url=f"{gateway_url.rstrip('/')}/llm/v1",
                api_key="runtime",
                http_client=self._http_client,
                max_retries=0,
            ),
        )

    async def aclose(self) -> None:
        await self._http_client.aclose()

    def build_model(
        self,
        provider: LlmProviderConfig,
        model: LlmModelConfig,
        preset: ProviderPreset,
    ) -> StreamingOpenAIChatModel:
        return StreamingOpenAIChatModel(
            model.model_name,
            provider=self._provider,
            profile=_openai_profile(model),
        )

    async def discover_models(
        self,
        provider: LlmProviderConfig,
        preset: ProviderPreset,
        price_map: PriceMap,
    ) -> list[DiscoveredLlmModel]:
        models: list[DiscoveredLlmModel] = []
        for model in await self._catalog_models(price_map=price_map):
            model_id = model.get("id")
            if not isinstance(model_id, str):
                continue
            models.append(
                DiscoveredLlmModel(
                    model_name=model_id,
                    display_name=model.get("display_name"),
                    context_length=discovered_context_length(
                        provider.kind,
                        model_id,
                        model,
                        price_map,
                    ),
                    pricing=resolve_pricing(
                        provider.kind,
                        model_id,
                        price_map=price_map,
                    ),
                )
            )
        return models


class OpenAICompatibleLlmClient:
    """Adapter for OpenAI-compatible chat/completions and model listing."""

    def __init__(self, *, http_client_factory: HttpClientFactory) -> None:
        self._http_client_factory = http_client_factory

    async def aclose(self) -> None:
        return None

    def build_model(
        self,
        provider: LlmProviderConfig,
        model: LlmModelConfig,
        preset: ProviderPreset,
    ) -> StreamingOpenAIChatModel:
        base_url = effective_base_url(provider, preset=preset)
        if not base_url:
            raise RuntimeError(f"LLM provider '{provider.id}' is missing a base URL.")
        if preset.model_discovery.strategy == "ollama_tags":
            base_url = join_url(base_url, "/v1")
        return StreamingOpenAIChatModel(
            model.model_name,
            provider=OpenAIProvider(
                openai_client=AsyncOpenAI(
                    base_url=base_url,
                    api_key=provider.api_key or "local-runtime",
                    http_client=self._http_client_factory(provider.id),
                    max_retries=0,
                ),
            ),
            profile=_openai_profile(model),
        )

    async def discover_models(
        self,
        provider: LlmProviderConfig,
        preset: ProviderPreset,
        price_map: PriceMap,
    ) -> list[DiscoveredLlmModel]:
        if preset.model_discovery.strategy == "ollama_tags":
            return await self._discover_ollama_models(provider, preset, price_map)
        return await self._discover_openai_models(provider, preset, price_map)

    async def _discover_openai_models(
        self,
        provider: LlmProviderConfig,
        preset: ProviderPreset,
        price_map: PriceMap,
    ) -> list[DiscoveredLlmModel]:
        base_url = effective_base_url(provider, preset=preset)
        if not base_url:
            raise RuntimeError("Provider base URL is required.")
        headers = {}
        if provider.api_key:
            headers["Authorization"] = f"Bearer {provider.api_key}"
        discovered: list[DiscoveredLlmModel] = []
        seen_model_names: set[str] = set()
        next_url = join_url(base_url, preset.model_discovery.path)
        next_params: dict[str, str] | None = None
        seen_requests: set[str] = set()
        async with make_http_client(timeout=_DISCOVERY_TIMEOUT) as client:
            for _page_index in range(MODEL_DISCOVERY_PAGE_LIMIT):
                request = client.build_request(
                    "GET", next_url, headers=headers, params=next_params
                )
                request_url = str(request.url)
                if request_url in seen_requests:
                    break
                seen_requests.add(request_url)

                response = await client.send(request)
                response.raise_for_status()
                payload = response.json()
                models = _response_models(payload)
                for model in models:
                    model_name = model.get("id")
                    if not isinstance(model_name, str) or model_name in seen_model_names:
                        continue
                    seen_model_names.add(model_name)
                    discovered.append(
                        DiscoveredLlmModel(
                            model_name=model_name,
                            display_name=model.get("display_name") or model_name,
                            context_length=discovered_context_length(
                                provider.kind,
                                model_name,
                                model,
                                price_map,
                            ),
                            pricing=resolve_pricing(
                                provider.kind,
                                model_name,
                                inline=(
                                    model.get("pricing")
                                    if isinstance(model.get("pricing"), dict)
                                    else None
                                ),
                                price_map=price_map,
                            ),
                        )
                    )

                next_request = _next_openai_models_page_request(
                    payload,
                    models,
                    base_url=base_url,
                    current_url=next_url,
                    link_next_url=response.links.get("next", {}).get("url"),
                )
                if next_request is None:
                    break
                next_url, next_params = next_request
            else:
                logger.info(
                    "llm_provider_model_discovery_page_limit_reached",
                    provider_id=provider.id,
                    provider_kind=provider.kind,
                    page_limit=MODEL_DISCOVERY_PAGE_LIMIT,
                )
        return discovered

    async def _discover_ollama_models(
        self,
        provider: LlmProviderConfig,
        preset: ProviderPreset,
        price_map: PriceMap,
    ) -> list[DiscoveredLlmModel]:
        base_url = effective_base_url(provider, preset=preset)
        if not base_url:
            raise RuntimeError("Provider base URL is required.")
        async with make_http_client(timeout=_DISCOVERY_TIMEOUT) as client:
            response = await client.get(join_url(base_url, preset.model_discovery.path))
            response.raise_for_status()
            payload = response.json()
            models = payload.get("models", []) if isinstance(payload, dict) else []
            model_entries = [
                model
                for model in models
                if isinstance(model, dict) and isinstance(model.get("name"), str)
            ]
            semaphore = asyncio.Semaphore(8)

            async def model_details(model_name: str) -> dict[str, Any]:
                try:
                    async with semaphore:
                        response = await client.post(
                            join_url(base_url, "/api/show"),
                            json={"model": model_name},
                        )
                        response.raise_for_status()
                        details = response.json()
                    return details if isinstance(details, dict) else {}
                except Exception as exc:
                    # /api/tags is sufficient for discovery; model details are
                    # optional enrichment and must not make the refresh fail.
                    logger.debug(
                        "ollama_model_context_discovery_failed",
                        provider_id=provider.id,
                        model_name=model_name,
                        error=redacted_error(exc),
                    )
                    return {}

            details = await asyncio.gather(
                *(model_details(model["name"]) for model in model_entries)
            )
            return [
                DiscoveredLlmModel(
                    model_name=model["name"],
                    display_name=model.get("name"),
                    context_length=discovered_context_length(
                        provider.kind,
                        model["name"],
                        detail,
                        price_map,
                    ),
                    pricing=resolve_pricing(provider.kind, model["name"], price_map=price_map),
                )
                for model, detail in zip(model_entries, details, strict=True)
            ]


class AnthropicLlmClient:
    #: Heavy SDK modules build_model imports; see LlmRegistry._build_model.
    sdk_modules = ("anthropic", "pydantic_ai.models.anthropic")

    def __init__(self, *, http_client_factory: HttpClientFactory) -> None:
        self._http_client_factory = http_client_factory

    async def aclose(self) -> None:
        return None

    def build_model(
        self,
        provider: LlmProviderConfig,
        model: LlmModelConfig,
        preset: ProviderPreset,
    ) -> AnthropicModel:
        # Imported here, not at module load: anthropic>=1 takes seconds to
        # import, and most runtimes never build an Anthropic model.
        from anthropic import AsyncAnthropic
        from pydantic_ai.models.anthropic import AnthropicModel
        from pydantic_ai.providers.anthropic import AnthropicProvider

        return AnthropicModel(
            model.model_name,
            provider=AnthropicProvider(
                anthropic_client=AsyncAnthropic(
                    api_key=provider.api_key,
                    base_url=effective_base_url(provider, preset=preset),
                    http_client=self._http_client_factory(provider.id),
                    max_retries=0,
                ),
            ),
        )

    async def discover_models(
        self,
        provider: LlmProviderConfig,
        preset: ProviderPreset,
        price_map: PriceMap,
    ) -> list[DiscoveredLlmModel]:
        base_url = effective_base_url(provider, preset=preset)
        if not base_url:
            raise RuntimeError("Provider base URL is required.")
        headers = {
            "x-api-key": provider.api_key or "",
            "anthropic-version": "2023-06-01",
        }
        async with make_http_client(timeout=_DISCOVERY_TIMEOUT) as client:
            response = await client.get(join_url(base_url, preset.model_discovery.path), headers=headers)
            response.raise_for_status()
            payload = response.json()
        models = payload.get("data", []) if isinstance(payload, dict) else []
        return [
            DiscoveredLlmModel(
                model_name=model["id"],
                display_name=model.get("display_name") or model.get("id"),
                context_length=discovered_context_length(
                    provider.kind,
                    model["id"],
                    model,
                    price_map,
                ),
                pricing=resolve_pricing(provider.kind, model["id"], price_map=price_map),
            )
            for model in models
            if isinstance(model, dict) and isinstance(model.get("id"), str)
        ]


class GeminiLlmClient:
    #: Heavy SDK modules build_model imports; see LlmRegistry._build_model.
    sdk_modules = ("pydantic_ai.models.google",)

    def __init__(self, *, http_client_factory: HttpClientFactory) -> None:
        self._http_client_factory = http_client_factory

    async def aclose(self) -> None:
        return None

    def build_model(
        self,
        provider: LlmProviderConfig,
        model: LlmModelConfig,
        preset: ProviderPreset,
    ) -> GoogleModel:
        # pydantic-ai v2 dropped GeminiModel/GoogleGLAProvider; GoogleModel talks
        # to the same Gemini API through google-genai, on our egress client.
        # Imported here for the same reason as Anthropic's: google-genai is heavy.
        from pydantic_ai.models.google import GoogleModel
        from pydantic_ai.providers.google import GoogleProvider

        return GoogleModel(
            model.model_name,
            provider=GoogleProvider(
                api_key=provider.api_key,
                http_client=self._http_client_factory(provider.id),
            ),
            # No provider-side tools, as under GeminiModel: web search stays the
            # local tool. Gemini before 3 rejects native and function tools in
            # one request, and provider-side work also makes a request unsafe
            # to replay (chat/request_recovery.py).
            profile=ModelProfile(supported_native_tools=frozenset()),
        )

    async def discover_models(
        self,
        provider: LlmProviderConfig,
        preset: ProviderPreset,
        price_map: PriceMap,
    ) -> list[DiscoveredLlmModel]:
        base_url = effective_base_url(provider, preset=preset)
        if not base_url:
            raise RuntimeError("Provider base URL is required.")
        async with make_http_client(timeout=_DISCOVERY_TIMEOUT) as client:
            response = await client.get(
                join_url(base_url, preset.model_discovery.path),
                params={"key": provider.api_key or ""},
            )
            response.raise_for_status()
            payload = response.json()
        models = payload.get("models", []) if isinstance(payload, dict) else []
        result: list[DiscoveredLlmModel] = []
        for model in models:
            if not isinstance(model, dict):
                continue
            methods = model.get("supportedGenerationMethods")
            if isinstance(methods, list) and "generateContent" not in methods:
                continue
            raw_name = model.get("name")
            if not isinstance(raw_name, str) or not raw_name:
                continue
            model_name = raw_name.removeprefix("models/")
            result.append(
                DiscoveredLlmModel(
                    model_name=model_name,
                    display_name=model.get("displayName") or model_name,
                    context_length=discovered_context_length(
                        provider.kind,
                        model_name,
                        model,
                        price_map,
                    ),
                    pricing=resolve_pricing(provider.kind, model_name, price_map=price_map),
                )
            )
        return result
