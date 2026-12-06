"""Constants, errors and state every part of ``LlmRegistry`` shares."""

from __future__ import annotations

import asyncio
import hashlib
import re
from collections.abc import Callable
from typing import TYPE_CHECKING, Any

import httpx2
from cairnly_sdk.marketplace import Marketplacer

from local_runtime.auth.facade import AuthFacade
from local_runtime.gateway.proxy import GatewayProxy
from local_runtime.gateway.request_delta import GatewayDeltaPolicy
from local_runtime.gateway.request_gzip import GatewayGzipPolicy
from local_runtime.gateway.settings import GatewaySettings, GatewaySettingsStore
from local_runtime.network import http as network_http
from local_runtime.settings import RuntimeSettings

from .clients import CairnlyGatewayLlmClient
from .presets import provider_preset_catalog_json
from .pricing import ModelMetadataMap
from .schemas import (
    LlmModelConfig,
    LlmProviderConfig,
    ProviderPreset,
)
from .store import (
    LlmProviderStore,
    LlmProviderStoreNotFoundError,
    build_llm_provider_store,
)

if TYPE_CHECKING:
    from local_runtime.llm.clients import LlmProviderClient
    from local_runtime.llm.schemas import ProviderKind

CAIRNLY_GATEWAY_PROVIDER_ID = "cairnly_gateway"
SYSTEM_PROVIDER_IDS = {CAIRNLY_GATEWAY_PROVIDER_ID}
DEFAULT_CONTEXT_WINDOW = 32_000

# Portable reasoning-effort vocabulary: pydantic-ai's unified ``Thinking`` with
# a ``low``/``medium``/``high`` default. The catalog can override per model.
GENERIC_REASONING_LEVELS: tuple[str, ...] = ("low", "medium", "high")


class LlmRegistryError(Exception):
    def __init__(
        self,
        status_code: int,
        message: str,
        code: str | None = None,
        context: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.message = message
        # Optional machine-readable cause. When omitted the HTTP layer falls
        # back to its status-derived code, so existing raise sites are
        # unchanged.
        self.code = code
        # Structured facts a localized client needs to rebuild ``message`` in
        # its own language (upstream status, the provider's own wording).
        self.context = context or {}

    def http_detail(self) -> str | dict[str, Any]:
        # Errors that name a specific cause use the structured-detail form the
        # envelope handler already understands; the rest keep the plain-string
        # detail (and its status-derived code) they have always had. Any extra
        # context rides along so localized clients can rebuild the sentence in
        # their own language instead of showing this English one.
        if self.code:
            return {"code": self.code, "message": self.message, **self.context}
        return self.message


def _slug(value: str) -> str:
    slug = re.sub(r"[^a-z0-9_-]+", "-", value.strip().lower())
    return slug.strip("-") or "provider"


class LlmRegistryBase:
    """Construction, lifecycle, the catalog user and user-provider storage."""

    def __init__(
        self,
        *,
        settings: RuntimeSettings,
        gateway: GatewayProxy,
        auth: AuthFacade,
        store: LlmProviderStore | None = None,
    ) -> None:
        self._settings = settings
        self._gateway = gateway
        self._auth = auth
        self._store = store or build_llm_provider_store(settings.resolved_data_dir)
        self._http_clients: dict[str, httpx2.AsyncClient] = {}
        # Bumped each time a provider's shared HTTP client is closed (settings
        # edit, delete). A model built earlier still holds the closed client,
        # whatever the provider's config says now; see build_fingerprint.
        self._provider_client_epochs: dict[str, int] = {}
        self._cairnly_gateway_client: CairnlyGatewayLlmClient | None = None
        self._gateway_model_payload_cache: dict[str, Any] | None = None
        self._gateway_model_cache_expires_at = 0.0
        self._gateway_model_retry_at = 0.0
        self._gateway_settings = GatewaySettingsStore(settings.resolved_data_dir)
        gateway_settings = self._gateway_settings.load()
        self._gateway_request_compression = GatewayGzipPolicy(
            enabled=gateway_settings.request_compression
        )
        self._gateway_request_delta = GatewayDeltaPolicy(enabled=gateway_settings.request_delta)
        self._gateway_model_cache_lock = asyncio.Lock()
        self._gateway_context_window_cache: dict[str, int] = {}
        self._provider_preset_payload_cache: dict[str, Any] | None = None
        self._provider_presets_by_kind_cache: dict[str, ProviderPreset] | None = None
        self._provider_preset_cache_expires_at = 0.0
        self._incognito_model_payload_cache: dict[str, Any] | None = None
        self._incognito_model_cache_expires_at = 0.0
        self._incognito_model_retry_at = 0.0
        self._incognito_model_cache_lock = asyncio.Lock()
        self._catalog_identity = None
        self._catalog_generation = 0
        self._pricing_map_cache: ModelMetadataMap | None = None
        self._pricing_map_loaded = False
        self._pricing_map_cache_expires_at = 0.0
        self._marketplace: Marketplacer | None = None
        provider_preset_catalog_json()

    async def gateway_settings(self) -> GatewaySettings:
        return await asyncio.to_thread(self._gateway_settings.load)

    async def update_gateway_settings(self, **changes: Any) -> GatewaySettings:
        settings = await self._gateway_settings.update(**changes)
        self._gateway_request_compression.enabled = settings.request_compression
        self._gateway_request_delta.enabled = settings.request_delta
        return settings

    async def aclose(self) -> None:
        for client in self._http_clients.values():
            await client.aclose()
        self._http_clients.clear()
        if self._cairnly_gateway_client is not None:
            await self._cairnly_gateway_client.aclose()
            self._cairnly_gateway_client = None
        if self._marketplace is not None:
            await self._marketplace.close()
            self._marketplace = None

    def clear_user_state(self) -> None:
        """Discard credentials and access-bearing catalogs on auth transitions."""
        self._catalog_identity = None
        self._catalog_generation += 1
        self._gateway_model_payload_cache = None
        self._gateway_model_cache_expires_at = 0
        self._gateway_model_retry_at = 0
        self._gateway_context_window_cache.clear()
        self._incognito_model_payload_cache = None
        self._incognito_model_cache_expires_at = 0
        self._incognito_model_retry_at = 0

    async def _user_identity(self) -> tuple[str, str, str]:
        """The signed-in account as (user_id, email, access-token hash)."""
        user = await self._auth.get_authenticated_user() or {}
        user_id = user.get("id") or user.get("user_id")
        email = str(user.get("email") or "").strip().lower()
        load_token = getattr(self._auth, "load_access_token", None)
        token = await load_token() if load_token is not None else None
        if not user_id or not email or not token:
            raise RuntimeError("Sign in to use hosted models.")
        return user_id, email, hashlib.sha256(token.encode()).hexdigest()

    async def _catalog_user(self) -> tuple[str, ...] | None:
        try:
            identity = await self._user_identity()
        except RuntimeError:
            # SDK/embedded sessions carry only an opaque token and no user
            # attributes, so identity() cannot produce a (user_id, email)
            # scope. The gateway scopes the model catalog by the bearer token
            # itself, so such sessions still get a real catalog — keyed by the
            # token hash for cache isolation and account-switch detection.
            token = None
            load_token = getattr(self._auth, "load_access_token", None)
            if load_token is not None:
                token = await load_token()
            if not token:
                self.clear_user_state()
                return None
            identity = ("token", hashlib.sha256(token.encode()).hexdigest())
        if identity != self._catalog_identity:
            self.clear_user_state()
            self._catalog_identity = identity
        return identity

    async def _close_provider_client(self, provider_id: str) -> None:
        client = self._http_clients.pop(provider_id, None)
        if client is not None:
            self._provider_client_epochs[provider_id] = (
                self._provider_client_epochs.get(provider_id, 0) + 1
            )
            await client.aclose()

    def _marketplace_client(self) -> Marketplacer:
        if self._marketplace is None:
            self._marketplace = Marketplacer(
                marketplace_url=self._settings.api_gateway_url,
                timeout_seconds=10.0,
                transport=network_http.runtime_transport(),
            )
        return self._marketplace

    async def _require_user_provider(self, provider_id: str) -> LlmProviderConfig:
        if provider_id in SYSTEM_PROVIDER_IDS:
            raise LlmRegistryError(403, "System LLM providers are managed by the runtime.")
        provider = await self._store.get(provider_id)
        if provider is None:
            raise LlmRegistryError(404, f"LLM provider '{provider_id}' was not found.")
        return provider

    async def _find_user_model(
        self, llm_id: str
    ) -> tuple[LlmProviderConfig, LlmModelConfig] | None:
        for provider in await self._store.list():
            if not provider.enabled:
                continue
            for model in provider.models:
                if model.enabled and model.llm_id == llm_id:
                    return provider, model
        return None

    async def _update_user_provider(
        self,
        provider_id: str,
        mutator: Callable[[LlmProviderConfig], LlmProviderConfig],
    ) -> LlmProviderConfig:
        if provider_id in SYSTEM_PROVIDER_IDS:
            raise LlmRegistryError(403, "System LLM providers are managed by the runtime.")
        try:
            return await self._store.update(provider_id, mutator)
        except LlmProviderStoreNotFoundError as exc:
            raise LlmRegistryError(404, f"LLM provider '{provider_id}' was not found.") from exc

    if TYPE_CHECKING:
        # Provided by the classes that compose the full service.
        async def _find_gateway_model(
            self,
            llm_id: str,
            *,
            allow_stale: bool = True,
        ) -> dict[str, Any] | None: ...
        async def _find_incognito_model(self, llm_id: str) -> dict[str, Any] | None: ...
        async def _gateway_model_payload(
            self,
            *,
            force_refresh: bool = False,
        ) -> dict[str, Any]: ...
        async def _gateway_models(
            self,
            *,
            price_map: ModelMetadataMap | None = None,
        ) -> list[dict[str, Any]]: ...
        async def _incognito_model_payload(
            self,
            *,
            force_refresh: bool = False,
        ) -> dict[str, Any]: ...
        async def list_models(self, *, incognito: bool = False) -> list[dict[str, Any]]: ...
        async def _pricing_map(self, *, force_refresh: bool = False) -> ModelMetadataMap | None: ...
        async def _provider_preset(self, kind: ProviderKind) -> ProviderPreset: ...
        def _cached_provider_preset(self, kind: ProviderKind) -> ProviderPreset: ...
        def _client_for_provider(
            self,
            provider: LlmProviderConfig,
            preset: ProviderPreset,
        ) -> LlmProviderClient: ...
        async def _incognito_models(self) -> list[dict[str, Any]]: ...
        def _gateway_provider_config(self, preset: ProviderPreset) -> LlmProviderConfig: ...
        async def _provider_preset_payload(
            self,
            *,
            force_refresh: bool = False,
        ) -> dict[str, Any]: ...
        async def _validate_image_assistance_model(
            self,
            llm_id: str,
            *,
            incognito: bool = False,
        ) -> None: ...
