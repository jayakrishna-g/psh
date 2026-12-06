"""Marketplace presets and prices, and the gateway and Incognito model catalogs."""

from __future__ import annotations

import time
from typing import Any

import httpx2
import structlog

from local_runtime.gateway.llm_catalog import context_windows_from_models_payload

from .presets import (
    generic_provider_preset,
    provider_preset,
    provider_preset_catalog_json,
    provider_presets_by_kind,
    validate_provider_preset_catalog_payload,
)
from .pricing import ModelMetadataMap, resolve_pricing
from .registry_base import (
    GENERIC_REASONING_LEVELS,
    CAIRNLY_GATEWAY_PROVIDER_ID,
    LlmRegistryBase,
    LlmRegistryError,
)
from .schemas import (
    ProviderKind,
    ProviderPreset,
    normalize_non_empty,
)

logger = structlog.get_logger(__name__)


def _catalog_access_error(exc: httpx2.HTTPStatusError) -> LlmRegistryError:
    """Keep credential/access denials from the catalog meaningful to the client."""
    status = exc.response.status_code
    if status == 401:
        return LlmRegistryError(status, "Sign in to use hosted models.", code="identity_required")
    return LlmRegistryError(status, "You do not have access to this model.", code="model_access_denied")


MARKETPLACE_PROVIDER_PRESETS_PATH = "/v1/store/llm/provider-presets"
MARKETPLACE_LITELLM_PRICES_PATH = "/v1/store/llm/prices"
MARKETPLACE_INCOGNITO_MODELS_PATH = "/v1/store/llm/incognito-models"
PROVIDER_PRESET_CACHE_TTL_SECONDS = 5 * 60
INCOGNITO_MODEL_CACHE_TTL_SECONDS = 30
PRICING_CACHE_TTL_SECONDS = 6 * 60 * 60
GATEWAY_MODEL_CACHE_TTL_SECONDS = 30
MARKETPLACE_ERROR_CACHE_TTL_SECONDS = 60
MODEL_CATALOG_ERROR_RETRY_SECONDS = 5


class LlmRegistryCatalog(LlmRegistryBase):
    """Cached catalog payloads fetched from the Marketplace and the gateways."""

    async def presets_payload(self, *, refresh: bool = False) -> dict[str, Any]:
        return await self._provider_preset_payload(force_refresh=refresh)

    async def refresh_marketplace_assets(self) -> dict[str, bool]:
        await self._provider_preset_payload(force_refresh=True)
        await self._pricing_map(force_refresh=True)
        # One catalog's outage must not stop the others refreshing: the normal
        # model picker refreshes through here when its own list is empty.
        incognito_refreshed = True
        try:
            await self._incognito_model_payload(force_refresh=True)
        except Exception as exc:
            incognito_refreshed = False
            logger.debug("Failed to refresh Incognito LLM catalog", error=str(exc))
        try:
            await self._gateway_model_payload(force_refresh=True)
        except Exception as exc:
            logger.debug("Failed to refresh gateway LLM catalog", error=str(exc))
        return {
            "provider_presets": self._provider_preset_payload_cache is not None,
            "prices": self._pricing_map_cache is not None,
            "incognito_models": incognito_refreshed
            and self._incognito_model_payload_cache is not None,
        }

    async def _gateway_model_payload(self, *, force_refresh: bool = False) -> dict[str, Any]:
        """Return a short-lived catalog scoped to the current authenticated user."""
        identity = await self._catalog_user()
        if identity is None:
            return {"object": "list", "data": []}
        now = time.monotonic()
        if not force_refresh and now < self._gateway_model_retry_at:
            raise LlmRegistryError(503, "Gateway model catalog is unavailable.", code="model_access_unavailable")
        if not force_refresh and now < self._gateway_model_cache_expires_at:
            if self._gateway_model_payload_cache is not None:
                return self._gateway_model_payload_cache
            raise RuntimeError("Gateway LLM model catalog is unavailable.")

        async with self._gateway_model_cache_lock:
            if identity != await self._catalog_user():
                raise RuntimeError("Account changed while loading models")
            now = time.monotonic()
            if not force_refresh and now < self._gateway_model_retry_at:
                raise LlmRegistryError(503, "Gateway model catalog is unavailable.", code="model_access_unavailable")
            if not force_refresh and now < self._gateway_model_cache_expires_at:
                if self._gateway_model_payload_cache is not None:
                    return self._gateway_model_payload_cache
                raise RuntimeError("Gateway LLM model catalog is unavailable.")
            try:
                generation = self._catalog_generation
                payload = await self._gateway.request_json(method="GET", path="/llm/v1/models")
                if generation != self._catalog_generation or identity != await self._catalog_user():
                    raise RuntimeError("Account changed while loading models")
                if not isinstance(payload, dict):
                    raise ValueError("Gateway LLM catalog payload is not an object.")
                self._gateway_request_compression.update(
                    payload, ttl_seconds=GATEWAY_MODEL_CACHE_TTL_SECONDS
                )
                self._gateway_request_delta.update(payload)
                self._gateway_model_payload_cache = payload
                self._gateway_context_window_cache = context_windows_from_models_payload(payload)
                self._gateway_model_cache_expires_at = now + GATEWAY_MODEL_CACHE_TTL_SECONDS
                self._gateway_model_retry_at = 0
            except Exception as exc:
                self._gateway_request_compression.update(None, ttl_seconds=0)
                self._gateway_request_delta.update(None)
                logger.debug("Failed to fetch gateway LLM model list", error=str(exc))
                if generation != self._catalog_generation or identity != await self._catalog_user():
                    raise
                self._gateway_model_retry_at = now + MODEL_CATALOG_ERROR_RETRY_SECONDS
                self._gateway_model_cache_expires_at = 0
                raise
            return self._gateway_model_payload_cache

    async def _find_gateway_model(self, llm_id: str, *, allow_stale: bool = True) -> dict[str, Any] | None:
        try:
            models = await self._gateway_models()
        except Exception:
            # Normal inference is authorized again by Gateway/Marketplace. Keep
            # metadata during an outage without granting stale Incognito access.
            if allow_stale:
                for raw in (self._gateway_model_payload_cache or {}).get("data", []):
                    if isinstance(raw, dict) and raw.get("id") == llm_id:
                        return {**raw, "llm_id": llm_id}
            return None
        return next((model for model in models if model.get("llm_id") == llm_id), None)

    async def _provider_preset_payload(self, *, force_refresh: bool = False) -> dict[str, Any]:
        now = time.monotonic()
        if (
            not force_refresh
            and self._provider_preset_payload_cache is not None
            and now < self._provider_preset_cache_expires_at
        ):
            return self._provider_preset_payload_cache
        try:
            path = (
                MARKETPLACE_PROVIDER_PRESETS_PATH
                if self._settings.api_gateway_url
                else "/catalog/llm/provider-presets"
            )
            payload = await self._marketplace_client().get_llm_provider_presets(
                path=path,
            )
            catalog = validate_provider_preset_catalog_payload(payload)
            if not catalog.providers:
                raise ValueError("Marketplace provider preset payload is empty.")
            self._provider_preset_payload_cache = catalog.model_dump(mode="json")
            self._provider_presets_by_kind_cache = {
                preset.kind: preset for preset in catalog.providers
            }
            self._provider_preset_cache_expires_at = (
                now + PROVIDER_PRESET_CACHE_TTL_SECONDS
            )
        except Exception as exc:
            logger.debug(
                "Failed to load Marketplace LLM provider presets; using runtime fallback",
                error=str(exc),
            )
            if self._provider_preset_payload_cache is None:
                self._provider_preset_payload_cache = provider_preset_catalog_json()
                self._provider_presets_by_kind_cache = provider_presets_by_kind()
            self._provider_preset_cache_expires_at = (
                now + MARKETPLACE_ERROR_CACHE_TTL_SECONDS
            )
        return self._provider_preset_payload_cache

    async def _provider_preset(self, kind: ProviderKind) -> ProviderPreset:
        await self._provider_preset_payload()
        return self._cached_provider_preset(kind)

    def _cached_provider_preset(self, kind: ProviderKind) -> ProviderPreset:
        cached = self._provider_presets_by_kind_cache
        if cached is not None and kind in cached:
            return cached[kind]
        try:
            return provider_preset(kind)
        except KeyError:
            return generic_provider_preset(kind)

    async def _pricing_map(self, *, force_refresh: bool = False) -> ModelMetadataMap | None:
        now = time.monotonic()
        if (
            not force_refresh
            and self._pricing_map_loaded
            and now < self._pricing_map_cache_expires_at
        ):
            return self._pricing_map_cache
        try:
            path = (
                MARKETPLACE_LITELLM_PRICES_PATH
                if self._settings.api_gateway_url
                else "/catalog/llm/prices"
            )
            payload = await self._marketplace_client().get_llm_prices(path=path)
            models = payload.get("models") if isinstance(payload, dict) else None
            if not isinstance(models, dict):
                raise ValueError("Marketplace LiteLLM price payload is missing 'models'.")
            normalized: ModelMetadataMap = {}
            for key, value in models.items():
                if not isinstance(key, str) or not isinstance(value, dict):
                    continue
                entry: dict[str, float | int] = {}
                for field in ("in", "out"):
                    raw = value.get(field)
                    if isinstance(raw, int | float) and not isinstance(raw, bool):
                        entry[field] = float(raw)
                raw_context_length = value.get("context_length")
                if (
                    isinstance(raw_context_length, int | float)
                    and not isinstance(raw_context_length, bool)
                    and raw_context_length > 0
                ):
                    entry["context_length"] = int(raw_context_length)
                if entry:
                    normalized[key] = entry
            self._pricing_map_cache = normalized
            self._pricing_map_cache_expires_at = now + PRICING_CACHE_TTL_SECONDS
        except Exception as exc:
            logger.debug(
                "Failed to load Marketplace LiteLLM prices",
                error=str(exc),
            )
            if not self._pricing_map_loaded:
                self._pricing_map_cache = None
            self._pricing_map_cache_expires_at = now + MARKETPLACE_ERROR_CACHE_TTL_SECONDS
        self._pricing_map_loaded = True
        return self._pricing_map_cache

    async def _incognito_models(self) -> list[dict[str, Any]]:
        payload = await self._incognito_model_payload()
        data = payload.get("data")
        return list(data) if isinstance(data, list) else []

    async def _find_incognito_model(self, llm_id: str) -> dict[str, Any] | None:
        return next(
            (model for model in await self._incognito_models() if model.get("llm_id") == llm_id),
            None,
        )

    def _normalize_incognito_model(self, raw: dict[str, Any]) -> dict[str, Any]:
        raw_llm_id = raw.get("llm_id") or raw.get("id")
        raw_model_name = raw.get("model_name")
        raw_display_name = raw.get("display_name")
        llm_id = normalize_non_empty(
            raw_llm_id if isinstance(raw_llm_id, str) else None
        )
        model_name = normalize_non_empty(
            raw_model_name if isinstance(raw_model_name, str) else None
        )
        if llm_id is None or model_name is None:
            raise ValueError("Incognito model entries require llm_id and model_name.")
        display_name = (
            normalize_non_empty(
                raw_display_name if isinstance(raw_display_name, str) else None
            )
            or model_name
        )
        context_length = raw.get("context_length")
        # Reasoning capability for the composer. Incognito models reason by
        # default with the portable vocabulary; the Marketplace catalog can
        # override either field per model.
        supports_reasoning = raw.get("supports_reasoning")
        supports_image_input = raw.get("supports_image_input")
        supports_document_input = raw.get("supports_document_input")
        supports_multiple_system_messages = raw.get(
            "supports_multiple_system_messages"
        )
        raw_levels = raw.get("reasoning_levels")
        reasoning_levels = (
            [level for level in raw_levels if isinstance(level, str) and level.strip()]
            if isinstance(raw_levels, list)
            else None
        )
        entry: dict[str, Any] = {
            "id": llm_id,
            "llm_id": llm_id,
            "model_name": model_name,
            "display_name": display_name,
            "description": raw.get("description", ""),
            "description_i18n": raw.get("description_i18n", {}),
            "default_reasoning_effort": raw.get("default_reasoning_effort", None),
            "image_assistance_model_id": raw.get("image_assistance_model_id"),
            "provider_id": CAIRNLY_GATEWAY_PROVIDER_ID,
            "provider_kind": "cairnly_gateway",
            "provider_label": self._cached_provider_preset("cairnly_gateway").display_name,
            "readonly": True,
            "runtime_managed": True,
            "incognito": True,
            "pricing": None,
            "supports_reasoning": (
                supports_reasoning if isinstance(supports_reasoning, bool) else True
            ),
            "reasoning_levels": (
                reasoning_levels if reasoning_levels else list(GENERIC_REASONING_LEVELS)
            ),
            "supports_image_input": (
                supports_image_input if isinstance(supports_image_input, bool) else False
            ),
            "supports_document_input": (
                supports_document_input if isinstance(supports_document_input, bool) else False
            ),
            "supports_multiple_system_messages": (
                supports_multiple_system_messages
                if isinstance(supports_multiple_system_messages, bool)
                else True
            ),
        }
        if (
            isinstance(context_length, int)
            and not isinstance(context_length, bool)
            and context_length > 0
        ):
            entry["context_length"] = context_length
        return entry

    async def _incognito_model_payload(
        self,
        *,
        force_refresh: bool = False,
    ) -> dict[str, Any]:
        """Load the signed-in user's authorized Incognito profiles."""
        identity = await self._catalog_user()
        if identity is None:
            return {"version": None, "data": []}
        now = time.monotonic()
        if not force_refresh and now < self._incognito_model_retry_at:
            raise LlmRegistryError(503, "Incognito model catalog is unavailable.", code="model_access_unavailable")
        if (
            not force_refresh
            and self._incognito_model_payload_cache is not None
            and now < self._incognito_model_cache_expires_at
        ):
            return self._incognito_model_payload_cache

        async with self._incognito_model_cache_lock:
            if identity != await self._catalog_user():
                return {"version": None, "data": []}
            now = time.monotonic()
            if not force_refresh and now < self._incognito_model_retry_at:
                raise LlmRegistryError(503, "Incognito model catalog is unavailable.", code="model_access_unavailable")
            if (
                not force_refresh
                and self._incognito_model_payload_cache is not None
                and now < self._incognito_model_cache_expires_at
            ):
                return self._incognito_model_payload_cache
            try:
                generation = self._catalog_generation
                payload = await self._gateway.request_json(
                    method="GET", path=MARKETPLACE_INCOGNITO_MODELS_PATH,
                )
                if generation != self._catalog_generation or identity != await self._catalog_user():
                    raise RuntimeError("Account changed while loading Incognito models")
                if not isinstance(payload, dict) or not isinstance(payload.get("data"), list):
                    raise ValueError("Marketplace Incognito model payload is invalid.")
                normalized: list[dict[str, Any]] = []
                seen: set[str] = set()
                for raw in payload["data"]:
                    if not isinstance(raw, dict):
                        continue
                    try:
                        model = self._normalize_incognito_model(raw)
                    except ValueError as exc:
                        logger.warning(
                            "Skipping invalid Marketplace Incognito model",
                            error=str(exc),
                        )
                        continue
                    if model["llm_id"] in seen:
                        continue
                    seen.add(model["llm_id"])
                    normalized.append(model)
                self._incognito_model_payload_cache = {
                    "version": payload.get("version"),
                    "data": normalized,
                }
                self._incognito_model_cache_expires_at = (
                    now + INCOGNITO_MODEL_CACHE_TTL_SECONDS
                )
                self._incognito_model_retry_at = 0
            except Exception as exc:
                logger.warning(
                    "Failed to load authorized Marketplace Incognito models",
                    error=str(exc),
                )
                if generation != self._catalog_generation or identity != await self._catalog_user():
                    return {"version": None, "data": []}
                self._incognito_model_cache_expires_at = 0
                self._incognito_model_retry_at = now + MODEL_CATALOG_ERROR_RETRY_SECONDS
                if isinstance(exc, httpx2.HTTPStatusError) and exc.response.status_code in (401, 403):
                    self._incognito_model_retry_at = 0
                    raise _catalog_access_error(exc) from exc
                raise LlmRegistryError(503, "Incognito model catalog is unavailable.", code="model_access_unavailable") from exc
            return self._incognito_model_payload_cache

    async def _gateway_models(
        self,
        *,
        price_map: ModelMetadataMap | None = None,
    ) -> list[dict[str, Any]]:
        preset = await self._provider_preset("cairnly_gateway")
        payload = await self._gateway_model_payload()
        models = payload.get("data", []) if isinstance(payload, dict) else []
        result: list[dict[str, Any]] = []
        for raw in models:
            if not isinstance(raw, dict):
                continue
            model_id = raw.get("id")
            if not isinstance(model_id, str) or not model_id:
                continue
            entry = dict(raw)
            entry["llm_id"] = model_id
            entry.setdefault("display_name", model_id)
            entry.setdefault("model_name", raw.get("model_name") or model_id)
            entry["upstream_provider_id"] = raw.get("provider_id")
            entry["execution_route"] = "llm_proxy"
            entry["provider_id"] = CAIRNLY_GATEWAY_PROVIDER_ID
            entry["provider_kind"] = "cairnly_gateway"
            entry["provider_label"] = preset.display_name
            entry["readonly"] = True
            entry["runtime_managed"] = True
            entry["incognito"] = False
            # Reasoning is opt-in per gateway model via the catalog; default off so
            # we never send reasoning effort to a model that doesn't support it.
            entry.setdefault("supports_reasoning", False)
            entry.setdefault("reasoning_levels", None)
            entry.setdefault("supports_image_input", False)
            entry.setdefault("supports_document_input", False)
            entry.setdefault("supports_multiple_system_messages", True)
            inline_pricing = raw.get("pricing") if isinstance(raw.get("pricing"), dict) else None
            pricing = resolve_pricing(
                "cairnly_gateway",
                model_id,
                inline=inline_pricing,
                price_map=price_map,
            )
            entry["pricing"] = pricing.model_dump() if pricing is not None else None
            result.append(entry)
        return result
