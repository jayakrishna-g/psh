"""Building runnable models, and answering per-model questions for fallback and recovery."""

from __future__ import annotations

import asyncio
import hashlib
import importlib
import json
import sys
from typing import Any

import httpx2
import structlog

from .clients import (
    AnthropicLlmClient,
    GeminiLlmClient,
    LlmProviderClient,
    OpenAICompatibleLlmClient,
    CairnlyGatewayLlmClient,
    effective_base_url,
)
from .pricing import resolve_context_length
from .registry_base import (
    DEFAULT_CONTEXT_WINDOW,
    CAIRNLY_GATEWAY_PROVIDER_ID,
    LlmRegistryBase,
    LlmRegistryError,
)
from .retry_transport import make_llm_http_client
from .schemas import (
    LlmModelConfig,
    LlmProviderConfig,
    ProviderPreset,
)

logger = structlog.get_logger(__name__)

# Model-config fields nothing in a built agent reads (catalog copy shown in the
# model picker): changing them must not rebuild warm agents.
_FINGERPRINT_IGNORED_MODEL_FIELDS = {"description", "description_i18n"}


class LlmRegistryModels(LlmRegistryBase):
    """Model construction, provider clients, fallback eligibility and model capabilities."""

    async def _validate_image_assistance_model(self, llm_id: str, *, incognito: bool = False) -> None:
        """Resolve only an available vision model inside the current catalog boundary."""
        models = await self.list_models(incognito=incognito)
        target = next((m for m in models if (m.get("id") or m.get("llm_id")) == llm_id), None)
        if target is None or not target.get("supports_image_input"):
            raise LlmRegistryError(
                422, "Configured image assistance model is unavailable or lacks image support."
            )

    async def build_image_assistance_model(self, llm_id: str, *, incognito: bool = False) -> Any:
        await self._validate_image_assistance_model(llm_id, incognito=incognito)
        return await self.build_model(llm_id, incognito=incognito)

    async def build_model(self, llm_id: str, *, incognito: bool = False) -> Any:
        model, _config = await self.build_model_with_config(
            llm_id,
            incognito=incognito,
        )
        return model

    async def build_model_with_config(
        self,
        llm_id: str,
        *,
        incognito: bool = False,
    ) -> tuple[Any, LlmModelConfig]:
        """Build a provider model while retaining its resolved catalog metadata."""

        incognito_model = (
            await self._find_incognito_model(llm_id)
            if incognito
            else None
        )
        if incognito_model is not None:
            # Incognito models use the same gateway credential path as every
            # other hosted model, without loading Marketplace presets.
            preset = self._cached_provider_preset("cairnly_gateway")
            provider = self._gateway_provider_config(preset)
            model = self._incognito_model_config(incognito_model)
            return (
                await self._build_model(provider, model, preset),
                model,
            )
        if incognito:
            raise LlmRegistryError(404, f"Incognito model '{llm_id}' is not enabled.")
        resolved = await self._find_user_model(llm_id)
        if resolved is None:
            preset = await self._provider_preset("cairnly_gateway")
            provider = self._gateway_provider_config(preset)
            gateway_model = await self._find_gateway_model(llm_id)
            model = (
                self._gateway_model_config(gateway_model)
                if gateway_model is not None
                else LlmModelConfig(
                    llm_id=llm_id,
                    model_name=llm_id,
                    display_name=llm_id,
                )
            )
            return (
                await self._build_model(provider, model, preset),
                model,
            )
        provider, model = resolved
        preset = await self._provider_preset(provider.kind)
        return (
            await self._build_model(provider, model, preset),
            model,
        )

    async def _build_model(
        self,
        provider: LlmProviderConfig,
        model: LlmModelConfig,
        preset: ProviderPreset,
    ) -> Any:
        client = self._client_for_provider(provider, preset)
        # The Anthropic and Gemini SDKs load on first use (most runtimes never
        # build those models) and take seconds to import: off the event loop,
        # or every chat stream on it stalls meanwhile.
        for module in getattr(client, "sdk_modules", ()):
            if module not in sys.modules:
                await asyncio.to_thread(importlib.import_module, module)
        return client.build_model(provider, model, preset)

    async def is_available_fallback(self, llm_id: str, *, incognito: bool = False) -> bool:
        """Never route automatic fallback to a custom provider or across privacy modes."""
        if incognito:
            return await self._find_incognito_model(llm_id) is not None
        if await self._find_user_model(llm_id) is not None:
            return False
        return await self._find_gateway_model(llm_id, allow_stale=False) is not None

    async def custom_recovery_fingerprint(self, llm_id: str) -> str | None:
        """Identify replay-safe custom adapter configuration without saving secrets."""
        resolved = await self._find_user_model(llm_id)
        if resolved is None:
            return None
        provider, model = resolved
        preset = await self._provider_preset(provider.kind)
        if not isinstance(self._client_for_provider(provider, preset), OpenAICompatibleLlmClient):
            return None
        identity = {
            "provider": provider.id, "kind": provider.kind,
            "base_url": effective_base_url(provider, preset=preset),
            "api_key": provider.api_key, "model": model.model_dump(mode="json"),
            "strategy": preset.model_discovery.strategy,
        }
        return hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()

    async def build_fingerprint(self, llm_id: str, *, incognito: bool = False) -> str | None:
        """Identify everything an agent built on ``llm_id`` bakes in about its model.

        A built agent holds a model object bound to the provider's credentials,
        base URL and HTTP client at build time, plus the context window and
        input capabilities resolved then. None of that follows later edits: a
        provider's key or URL changed in settings (which also closes the
        provider's shared client), a provider or model deleted, a catalog
        refresh that moves a context window. The agent compares this value at
        the start of each turn and rebuilds when it differs.

        Resolved through the same lookups ``build_model_with_config``,
        ``get_context_window`` and ``get_input_capabilities`` use, so it names
        exactly what a rebuild would pick up; secrets are hashed, never stored.
        ``None`` means the registry could not say right now (an outage). That is
        "unknown", not "changed": the caller keeps a working agent.
        """
        try:
            identity: dict[str, Any]
            if incognito:
                raw = await self._find_incognito_model(llm_id)
                identity = {
                    "route": "incognito",
                    # The projection the build uses, not the raw catalog entry:
                    # pricing, labels and descriptions the build never reads
                    # must not rebuild warm agents when the catalog refreshes.
                    "model": self._incognito_model_config(raw).model_dump(mode="json", exclude=_FINGERPRINT_IGNORED_MODEL_FIELDS) if raw else None,
                }
            elif (resolved := await self._find_user_model(llm_id)) is not None:
                provider, model = resolved
                preset = await self._provider_preset(provider.kind)
                identity = {
                    "route": "user",
                    "provider": provider.id,
                    "kind": provider.kind,
                    "base_url": effective_base_url(provider, preset=preset),
                    "api_key": provider.api_key,
                    # Re-saving a provider with the same key still closes its
                    # client; a model built before that holds the closed one.
                    "client_epoch": self._provider_client_epochs.get(provider.id, 0),
                    "model": model.model_dump(mode="json", exclude=_FINGERPRINT_IGNORED_MODEL_FIELDS),
                }
            else:
                raw = await self._find_gateway_model(llm_id)
                identity = {
                    "route": "gateway",
                    "model": self._gateway_model_config(raw).model_dump(mode="json", exclude=_FINGERPRINT_IGNORED_MODEL_FIELDS) if raw else None,
                }
            identity["context_window"] = await self.get_context_window(llm_id, incognito=incognito)
            identity["input"] = await self.get_input_capabilities(llm_id, incognito=incognito)
        except Exception:
            logger.debug("Model fingerprint unavailable", llm_id=llm_id, exc_info=True)
            return None
        blob = json.dumps(identity, sort_keys=True, default=str).encode()
        return hashlib.sha256(blob).hexdigest()[:20]

    async def is_user_configured_model(
        self,
        llm_id: str,
        *,
        incognito: bool = False,
    ) -> bool:
        """Whether the credentials behind ``llm_id`` are the user's own.

        Mirrors ``build_model``'s routing. Incognito models and gateway
        catalog models run on platform-managed credentials the user can neither
        see nor fix, so failure copy for them must not say "check your API key"
        or "check the Base URL" — there is no setting for them to check. Only a
        model resolved from a user provider is theirs to correct.
        """

        if incognito:
            return False
        return await self._find_user_model(llm_id) is not None

    async def get_input_capabilities(
        self,
        llm_id: str,
        *,
        incognito: bool = False,
    ) -> tuple[bool, bool]:
        """Return conservative ``(image, document)`` input support for a model."""

        incognito_model = (
            await self._find_incognito_model(llm_id)
            if incognito
            else None
        )
        if incognito_model is not None:
            model = self._incognito_model_config(incognito_model)
            return model.supports_image_input, model.supports_document_input
        if incognito:
            return False, False

        resolved = await self._find_user_model(llm_id)
        if resolved is not None:
            _provider, model = resolved
            return model.supports_image_input, model.supports_document_input

        gateway_model = await self._find_gateway_model(llm_id)
        if gateway_model is None:
            return False, False
        model = self._gateway_model_config(gateway_model)
        return model.supports_image_input, model.supports_document_input

    async def get_context_window(self, llm_id: str, *, incognito: bool = False) -> int:
        incognito_model = (
            await self._find_incognito_model(llm_id)
            if incognito
            else None
        )
        if incognito_model is not None:
            context_length = incognito_model.get("context_length")
            return (
                context_length
                if isinstance(context_length, int) and context_length > 0
                else DEFAULT_CONTEXT_WINDOW
            )
        if incognito:
            raise LlmRegistryError(404, f"Incognito model '{llm_id}' is not enabled.")
        resolved = await self._find_user_model(llm_id)
        if resolved is not None:
            provider, model = resolved
            if model.context_length is not None:
                return model.context_length
            inferred = resolve_context_length(
                provider.kind,
                model.model_name,
                metadata_map=await self._pricing_map(),
            )
            return inferred or DEFAULT_CONTEXT_WINDOW
        try:
            await self._gateway_model_payload()
        except Exception:
            return self._gateway_context_window_cache.get(llm_id, DEFAULT_CONTEXT_WINDOW)
        return self._gateway_context_window_cache.get(llm_id, DEFAULT_CONTEXT_WINDOW)

    def _client_for_provider(
        self,
        provider: LlmProviderConfig,
        preset: ProviderPreset,
    ) -> LlmProviderClient:
        strategy = preset.model_discovery.strategy
        if strategy == "cairnly_gateway":
            return self._gateway_client()
        if strategy == "anthropic_models":
            return AnthropicLlmClient(http_client_factory=self._http_client)
        if strategy == "gemini_models":
            return GeminiLlmClient(http_client_factory=self._http_client)
        return OpenAICompatibleLlmClient(http_client_factory=self._http_client)

    def _gateway_client(self) -> CairnlyGatewayLlmClient:
        if self._cairnly_gateway_client is None:
            gateway_url = self._settings.api_gateway_url
            if not gateway_url:
                raise RuntimeError(
                    "Gateway LLMs require RUNTIME_API_GATEWAY_URL or service discovery."
                )
            self._cairnly_gateway_client = CairnlyGatewayLlmClient(
                gateway_url=gateway_url,
                auth=self._auth,
                catalog_models=self._gateway_models,
                compression=self._gateway_request_compression,
                delta=self._gateway_request_delta,
            )
        return self._cairnly_gateway_client

    def _http_client(self, provider_id: str) -> httpx2.AsyncClient:
        client = self._http_clients.get(provider_id)
        if client is None:
            client = make_llm_http_client()
            self._http_clients[provider_id] = client
        return client

    def _gateway_provider_config(self, preset: ProviderPreset) -> LlmProviderConfig:
        return LlmProviderConfig(
            id=CAIRNLY_GATEWAY_PROVIDER_ID,
            kind="cairnly_gateway",
            display_name=preset.display_name,
            enabled=True,
        )

    def _incognito_model_config(self, model: dict[str, Any]) -> LlmModelConfig:
        return LlmModelConfig(
            llm_id=model["llm_id"],
            model_name=model["model_name"],
            display_name=model["display_name"],
            context_length=model.get("context_length"),
            supports_reasoning=bool(model.get("supports_reasoning", True)),
            reasoning_levels=model.get("reasoning_levels"),
            description=model.get("description") or "",
            description_i18n=model.get("description_i18n") or {},
            default_reasoning_effort=model.get("default_reasoning_effort"),
            image_assistance_model_id=model.get("image_assistance_model_id"),
            supports_image_input=bool(model.get("supports_image_input", False)),
            supports_document_input=bool(model.get("supports_document_input", False)),
            supports_multiple_system_messages=bool(
                model.get("supports_multiple_system_messages", True)
            ),
        )

    def _gateway_model_config(self, model: dict[str, Any]) -> LlmModelConfig:
        llm_id = str(model["llm_id"])
        return LlmModelConfig(
            llm_id=llm_id,
            model_name=str(model.get("model_name") or llm_id),
            display_name=str(model.get("display_name") or llm_id),
            context_length=model.get("context_length"),
            supports_reasoning=bool(model.get("supports_reasoning", False)),
            reasoning_levels=model.get("reasoning_levels"),
            description=model.get("description") or "",
            description_i18n=model.get("description_i18n") or {},
            default_reasoning_effort=model.get("default_reasoning_effort"),
            image_assistance_model_id=model.get("image_assistance_model_id"),
            supports_image_input=bool(model.get("supports_image_input", False)),
            supports_document_input=bool(model.get("supports_document_input", False)),
            supports_multiple_system_messages=bool(
                model.get("supports_multiple_system_messages", True)
            ),
        )
