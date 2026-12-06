"""Listing LLM providers and models, and editing user-configured ones."""

from __future__ import annotations

from collections.abc import Iterable
from typing import Any

import structlog

from .clients import (
    effective_base_url,
    error_code,
    provider_failure_context,
    redacted_error,
)
from .pricing import ModelMetadataMap, resolve_context_length, resolve_pricing
from .registry_base import (
    GENERIC_REASONING_LEVELS,
    SYSTEM_PROVIDER_IDS,
    CAIRNLY_GATEWAY_PROVIDER_ID,
    LlmRegistryBase,
    LlmRegistryError,
    _slug,
)
from .schemas import (
    LlmDiscoveryResponse,
    LlmModelConfig,
    LlmModelCreateRequest,
    LlmModelUpdateRequest,
    LlmProviderConfig,
    LlmProviderCreateRequest,
    LlmProviderResponse,
    LlmProviderUpdateRequest,
    ProviderKind,
    ProviderPreset,
    normalize_non_empty,
    utc_now_iso,
)
from .store import LlmProviderStoreConflictError

logger = structlog.get_logger(__name__)


class LlmRegistryProviders(LlmRegistryBase):
    """Provider and model listings, user provider CRUD and model discovery."""

    async def list_providers(
        self,
        *,
        include_system: bool = True,
        incognito: bool = False,
    ) -> list[LlmProviderResponse]:
        # The hosted gateway is a Cairnly Cloud service: list it only when this
        # runtime has one configured.
        include_gateway = include_system and bool(self._settings.api_gateway_url)
        if incognito:
            return [await self._incognito_provider_response()] if include_gateway else []

        responses: list[LlmProviderResponse] = []
        await self._provider_preset_payload()
        price_map = await self._pricing_map()
        if include_gateway:
            responses.append(await self._gateway_provider_response(price_map=price_map))
        for provider in await self._store.list():
            responses.append(self._provider_response(provider, price_map=price_map))
        return responses

    async def list_models(self, *, incognito: bool = False) -> list[dict[str, Any]]:
        if incognito:
            return await self._incognito_models()

        models: list[dict[str, Any]] = []
        seen: set[str] = set()
        await self._provider_preset_payload()
        price_map = await self._pricing_map()
        try:
            gateway_models = await self._gateway_models(price_map=price_map)
        except Exception as exc:
            logger.debug("Failed to load gateway LLM models", error=str(exc))
            gateway_models = []
        for model in gateway_models:
            model_id = model.get("id")
            if isinstance(model_id, str):
                seen.add(model_id)
                models.append(model)
        for provider in await self._store.list():
            if not provider.enabled:
                continue
            for model in provider.models:
                if not model.enabled:
                    continue
                if model.llm_id in seen:
                    continue
                seen.add(model.llm_id)
                models.append(self._model_entry(provider, model, price_map=price_map))
        return models

    async def openai_models_payload(self, *, incognito: bool = False) -> dict[str, Any]:
        return {
            "object": "list",
            "data": await self.list_models(incognito=incognito),
        }

    async def create_provider(self, body: LlmProviderCreateRequest) -> LlmProviderResponse:
        if body.kind in SYSTEM_PROVIDER_IDS:
            raise LlmRegistryError(403, "System LLM providers are managed by the runtime.")
        preset = await self._provider_preset(body.kind)
        base_url = self._base_url_for_request(body.kind, body.base_url, preset=preset)

        def create(existing: list[LlmProviderConfig]) -> LlmProviderConfig:
            provider_id = normalize_non_empty(body.id) or self._unique_provider_id(
                body.kind,
                existing,
            )
            return LlmProviderConfig(
                id=provider_id,
                kind=body.kind,
                display_name=normalize_non_empty(body.display_name)
                or preset.display_name,
                base_url=base_url,
                api_key=normalize_non_empty(body.api_key),
                enabled=body.enabled,
                models=list(body.models),
            )

        try:
            provider = await self._store.create(create)
        except LlmProviderStoreConflictError as exc:
            raise LlmRegistryError(409, f"LLM provider '{exc}' already exists.") from exc
        return self._provider_response(provider, price_map=await self._pricing_map())

    async def update_provider(
        self, provider_id: str, body: LlmProviderUpdateRequest
    ) -> LlmProviderResponse:
        current = await self._require_user_provider(provider_id)
        preset = await self._provider_preset(current.kind)

        def mutate(provider: LlmProviderConfig) -> LlmProviderConfig:
            update: dict[str, Any] = provider.model_dump(mode="python")
            if body.display_name is not None:
                update["display_name"] = normalize_non_empty(body.display_name) or provider.display_name
            if body.base_url is not None:
                update["base_url"] = self._base_url_for_request(
                    provider.kind,
                    body.base_url,
                    preset=preset,
                )
            if body.api_key is not None:
                update["api_key"] = normalize_non_empty(body.api_key)
            if body.enabled is not None:
                update["enabled"] = body.enabled
            update["updated_at"] = utc_now_iso()
            return LlmProviderConfig.model_validate(update)

        updated = await self._update_user_provider(provider_id, mutate)
        await self._close_provider_client(provider_id)
        return self._provider_response(updated, price_map=await self._pricing_map())

    async def delete_provider(self, provider_id: str) -> None:
        if provider_id in SYSTEM_PROVIDER_IDS:
            raise LlmRegistryError(403, "System LLM providers cannot be deleted.")
        deleted = await self._store.delete(provider_id)
        await self._close_provider_client(provider_id)
        if not deleted:
            raise LlmRegistryError(404, f"LLM provider '{provider_id}' was not found.")

    async def add_model(
        self, provider_id: str, body: LlmModelCreateRequest
    ) -> LlmProviderResponse:
        model_name = normalize_non_empty(body.model_name)
        if model_name is None:
            raise LlmRegistryError(422, "model_name is required.")
        if body.image_assistance_model_id:
            target_id = body.image_assistance_model_id.strip()
            if target_id == (normalize_non_empty(body.llm_id) or f"{provider_id}:{model_name}"):
                raise LlmRegistryError(422, "A model cannot provide its own image assistance.")
            await self._validate_image_assistance_model(target_id)
        metadata_map = await self._pricing_map()

        def mutate(provider: LlmProviderConfig) -> LlmProviderConfig:
            llm_id = normalize_non_empty(body.llm_id) or f"{provider.id}:{model_name}"
            model = LlmModelConfig(
                llm_id=llm_id,
                model_name=model_name,
                display_name=normalize_non_empty(body.display_name) or model_name,
                context_length=body.context_length
                or resolve_context_length(
                    provider.kind,
                    model_name,
                    metadata_map=metadata_map,
                ),
                enabled=body.enabled,
                supports_reasoning=body.supports_reasoning,
                reasoning_levels=body.reasoning_levels,
                image_assistance_model_id=normalize_non_empty(body.image_assistance_model_id),
                supports_image_input=body.supports_image_input,
                supports_document_input=body.supports_document_input,
                supports_multiple_system_messages=body.supports_multiple_system_messages,
            )
            models = [existing for existing in provider.models if existing.llm_id != llm_id]
            models.append(model)
            return provider.model_copy(
                update={"models": models, "updated_at": utc_now_iso()}
            )

        updated = await self._update_user_provider(provider_id, mutate)
        return self._provider_response(updated, price_map=metadata_map)

    async def update_model(
        self, provider_id: str, llm_id: str, body: LlmModelUpdateRequest
    ) -> LlmProviderResponse:
        if body.image_assistance_model_id:
            target_id = body.image_assistance_model_id.strip()
            if target_id == llm_id:
                raise LlmRegistryError(422, "A model cannot provide its own image assistance.")
            await self._validate_image_assistance_model(target_id)

        def mutate(provider: LlmProviderConfig) -> LlmProviderConfig:
            models: list[LlmModelConfig] = []
            found = False
            for model in provider.models:
                if model.llm_id != llm_id:
                    models.append(model)
                    continue
                found = True
                update: dict[str, Any] = {
                    key: value
                    for key, value in {
                        "display_name": body.display_name,
                        "context_length": body.context_length,
                        "enabled": body.enabled,
                        "supports_reasoning": body.supports_reasoning,
                        "reasoning_levels": body.reasoning_levels,
                        "supports_image_input": body.supports_image_input,
                        "supports_document_input": body.supports_document_input,
                        "supports_multiple_system_messages": (
                            body.supports_multiple_system_messages
                        ),
                    }.items()
                    if value is not None
                }
                # An explicit ``reasoning_levels: null`` in the payload clears a
                # previous override back to the runtime default; omitting the
                # field entirely leaves it untouched (PATCH semantics).
                if body.reasoning_levels is None and "reasoning_levels" in body.model_fields_set:
                    update["reasoning_levels"] = None
                if "image_assistance_model_id" in body.model_fields_set:
                    update["image_assistance_model_id"] = normalize_non_empty(body.image_assistance_model_id)
                models.append(model.model_copy(update=update))
            if not found:
                raise LlmRegistryError(404, f"LLM model '{llm_id}' was not found.")
            return provider.model_copy(
                update={"models": models, "updated_at": utc_now_iso()}
            )

        updated = await self._update_user_provider(provider_id, mutate)
        return self._provider_response(updated, price_map=await self._pricing_map())

    async def delete_model(self, provider_id: str, llm_id: str) -> LlmProviderResponse:
        def mutate(provider: LlmProviderConfig) -> LlmProviderConfig:
            models = [model for model in provider.models if model.llm_id != llm_id]
            if len(models) == len(provider.models):
                raise LlmRegistryError(404, f"LLM model '{llm_id}' was not found.")
            return provider.model_copy(
                update={"models": models, "updated_at": utc_now_iso()}
            )

        updated = await self._update_user_provider(provider_id, mutate)
        return self._provider_response(updated, price_map=await self._pricing_map())

    async def delete_models(
        self, provider_id: str, llm_ids: list[str] | None
    ) -> LlmProviderResponse:
        """Remove many models in a single save.

        ``llm_ids=None`` clears every model (used by "Hide all"); a list removes
        just those. Doing the whole batch in one read-modify-write avoids the
        same-provider lost-update that firing N concurrent single deletes caused
        (each rewrote the provider's model list from a stale snapshot). Writes to
        the shared provider index are also serialized by the store's write lock.
        """
        price_map = await self._pricing_map()

        def mutate(provider: LlmProviderConfig) -> LlmProviderConfig:
            if llm_ids is None:
                remaining: list[LlmModelConfig] = []
            else:
                targets = {normalize_non_empty(value) for value in llm_ids}
                targets.discard(None)
                remaining = [model for model in provider.models if model.llm_id not in targets]
            if len(remaining) == len(provider.models):
                return provider
            return provider.model_copy(
                update={"models": remaining, "updated_at": utc_now_iso()}
            )

        updated = await self._update_user_provider(provider_id, mutate)
        return self._provider_response(updated, price_map=price_map)

    async def discover_models(self, provider_id: str) -> LlmDiscoveryResponse:
        price_map = await self._pricing_map()
        if provider_id == CAIRNLY_GATEWAY_PROVIDER_ID:
            preset = await self._provider_preset("cairnly_gateway")
            provider = self._gateway_provider_config(preset)
            models = await self._client_for_provider(provider, preset).discover_models(
                provider,
                preset,
                price_map,
            )
            return LlmDiscoveryResponse(provider_id=provider_id, models=models)
        provider = await self._require_user_provider(provider_id)
        preset = await self._provider_preset(provider.kind)
        discovery = preset.model_discovery
        base_url = effective_base_url(provider, preset=preset)
        if not base_url:
            raise LlmRegistryError(
                422, "Provider base URL is required.", "provider_base_url_required"
            )
        if discovery.requires_api_key and not provider.api_key:
            raise LlmRegistryError(
                422, "Provider API key is required.", "provider_api_key_required"
            )

        try:
            models = await self._client_for_provider(provider, preset).discover_models(
                provider,
                preset,
                price_map,
            )
        except Exception as exc:
            message = redacted_error(exc, api_key=provider.api_key)
            code = error_code(exc)
            logger.info(
                "llm_provider_discovery_failed",
                provider_id=provider.id,
                provider_kind=provider.kind,
                error_code=code,
                error=message,
            )
            # Keep the HTTP status at 502 for every upstream failure: a 401
            # here is the *provider* rejecting the key, and surfacing it as a
            # runtime 401 would trip the desktop's session-expiry handling and
            # log the user out. The cause travels in ``code`` instead.
            raise LlmRegistryError(
                502, message, code, provider_failure_context(exc, api_key=provider.api_key)
            ) from exc
        return LlmDiscoveryResponse(provider_id=provider_id, models=models)

    def _provider_response(
        self,
        provider: LlmProviderConfig,
        *,
        price_map: ModelMetadataMap | None = None,
    ) -> LlmProviderResponse:
        preset = self._cached_provider_preset(provider.kind)
        payload = provider.redacted()
        payload.pop("models", None)
        return LlmProviderResponse(
            **payload,
            readonly=False,
            runtime_managed=False,
            incognito=False,
            icon_key=preset.icon_key,
            brand_color=preset.brand_color,
            models=[
                self._model_entry(provider, model, price_map=price_map)
                for model in provider.models
            ],
        )

    async def _gateway_provider_response(
        self,
        *,
        price_map: ModelMetadataMap | None = None,
    ) -> LlmProviderResponse:
        preset = await self._provider_preset("cairnly_gateway")
        unavailable_reason = None
        try:
            models = await self._gateway_models(price_map=price_map)
        except Exception as exc:
            logger.debug("Failed to load gateway provider models", error=str(exc))
            models = []
            unavailable_reason = "Cairnly Gateway models are unavailable."
        return LlmProviderResponse(
            id=CAIRNLY_GATEWAY_PROVIDER_ID,
            kind="cairnly_gateway",
            display_name=preset.display_name,
            enabled=True,
            has_api_key=False,
            readonly=True,
            runtime_managed=True,
            incognito=False,
            icon_key=preset.icon_key,
            brand_color=preset.brand_color,
            unavailable_reason=unavailable_reason,
            models=models,
        )

    async def _incognito_provider_response(self) -> LlmProviderResponse:
        """Incognito models, served through Cairnly Gateway with the user's own session."""
        # Cached/bundled preset only: Incognito listings never load Marketplace data.
        preset = self._cached_provider_preset("cairnly_gateway")
        signed_in = bool(await self._auth.get_authenticated_user())
        return LlmProviderResponse(
            id=CAIRNLY_GATEWAY_PROVIDER_ID,
            kind="cairnly_gateway",
            display_name=preset.display_name,
            enabled=True,
            has_api_key=signed_in,
            readonly=True,
            runtime_managed=True,
            incognito=True,
            icon_key=preset.icon_key,
            brand_color=preset.brand_color,
            unavailable_reason=None if signed_in else "Sign in to use hosted models.",
            models=await self._incognito_models(),
        )

    def _model_entry(
        self,
        provider: LlmProviderConfig,
        model: LlmModelConfig,
        *,
        price_map: ModelMetadataMap | None = None,
    ) -> dict[str, Any]:
        entry: dict[str, Any] = {
            "id": model.llm_id,
            "llm_id": model.llm_id,
            "model_name": model.model_name,
            "display_name": model.display_name or model.model_name,
            "provider_id": provider.id,
            "provider_kind": provider.kind,
            "provider_label": provider.display_name,
            "readonly": False,
            "runtime_managed": False,
            "incognito": False,
            "enabled": model.enabled,
            "description": model.description,
            "description_i18n": model.description_i18n,
            "default_reasoning_effort": model.default_reasoning_effort,
            "image_assistance_model_id": model.image_assistance_model_id,
            "supports_reasoning": model.supports_reasoning,
            "supports_image_input": model.supports_image_input,
            "supports_document_input": model.supports_document_input,
            "supports_multiple_system_messages": model.supports_multiple_system_messages,
            # When a model reasons but has no explicit levels, fall back to the
            # portable generic set (transmitted via unified ``Thinking``).
            "reasoning_levels": (
                list(model.reasoning_levels)
                if model.reasoning_levels
                else (list(GENERIC_REASONING_LEVELS) if model.supports_reasoning else None)
            ),
        }
        effective_context_length = model.context_length or resolve_context_length(
            provider.kind,
            model.model_name,
            metadata_map=price_map,
        )
        if effective_context_length is not None:
            entry["context_length"] = effective_context_length
        pricing = resolve_pricing(provider.kind, model.model_name, price_map=price_map)
        if pricing is not None:
            entry["pricing"] = pricing.model_dump()
        return entry

    def _unique_provider_id(
        self, kind: ProviderKind, existing: Iterable[LlmProviderConfig]
    ) -> str:
        base = _slug(kind)
        used = {provider.id for provider in existing}
        if base not in used:
            return base
        index = 2
        while f"{base}-{index}" in used:
            index += 1
        return f"{base}-{index}"

    def _base_url_for_request(
        self,
        kind: ProviderKind,
        requested_base_url: str | None,
        *,
        preset: ProviderPreset | None = None,
    ) -> str | None:
        preset = preset or self._cached_provider_preset(kind)
        if preset.base_url_editable:
            return normalize_non_empty(requested_base_url) or preset.base_url
        return preset.base_url
