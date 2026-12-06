from __future__ import annotations

from datetime import UTC, datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

ProviderKind = str

AuthType = Literal["none", "api_key", "optional_api_key"]
DiscoveryStrategy = Literal[
    "cairnly_gateway",
    "openai_models",
    "anthropic_models",
    "gemini_models",
    "ollama_tags",
]


def utc_now_iso() -> str:
    return datetime.now(UTC).isoformat()


def normalize_non_empty(value: str | None) -> str | None:
    if not isinstance(value, str):
        return None
    stripped = value.strip()
    return stripped or None


class ProviderAuthPreset(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: AuthType
    field_label: str | None = None
    placeholder: str | None = None
    help: str
    api_key_url: str | None = None


class ModelDiscoveryPreset(BaseModel):
    model_config = ConfigDict(extra="forbid")

    strategy: DiscoveryStrategy
    path: str
    requires_api_key: bool = False


class ProviderPreset(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: ProviderKind
    display_name: str
    description: str
    icon_key: str
    brand_color: str
    base_url: str | None = None
    base_url_editable: bool = False
    system_managed: bool = False
    readonly: bool = False
    auth: ProviderAuthPreset
    docs_url: str | None = None
    model_discovery: ModelDiscoveryPreset

    @field_validator("kind")
    @classmethod
    def validate_kind(cls, value: str) -> str:
        normalized = normalize_non_empty(value)
        if normalized is None:
            raise ValueError("provider kind must be a non-empty string")
        return normalized


class ProviderPresetCatalog(BaseModel):
    model_config = ConfigDict(extra="forbid")

    version: int = 1
    providers: list[ProviderPreset]

    @field_validator("providers")
    @classmethod
    def validate_unique_provider_kinds(
        cls, value: list[ProviderPreset]
    ) -> list[ProviderPreset]:
        kinds = [provider.kind for provider in value]
        if len(kinds) != len(set(kinds)):
            raise ValueError("provider preset kinds must be unique")
        return value


class LlmModelConfig(BaseModel):
    model_config = ConfigDict(extra="ignore")

    llm_id: str
    model_name: str
    display_name: str | None = None
    context_length: int | None = Field(default=None, gt=0)
    enabled: bool = True
    description: str = ""
    description_i18n: dict[str, str] = Field(default_factory=dict)
    default_reasoning_effort: str | None = None
    image_assistance_model_id: str | None = None
    # Per-model reasoning/thinking capability. ``supports_reasoning`` gates the
    # composer's thinking picker; ``reasoning_levels`` is the wire vocabulary the
    # model accepts (e.g. ``low``/``high``/``max``). When levels are omitted
    # the runtime supplies a provider-appropriate default.
    supports_reasoning: bool = False
    reasoning_levels: list[str] | None = None
    # Binary input is opt-in. OpenAI-compatible endpoints vary widely here, so
    # an absent capability must never be interpreted as multimodal support.
    supports_image_input: bool = False
    supports_document_input: bool = False
    supports_multiple_system_messages: bool = True

    @field_validator("llm_id", "model_name")
    @classmethod
    def validate_identifier(cls, value: str) -> str:
        normalized = normalize_non_empty(value)
        if normalized is None:
            raise ValueError("value must be a non-empty string")
        return normalized


class LlmProviderConfig(BaseModel):
    model_config = ConfigDict(extra="ignore")

    id: str
    kind: ProviderKind
    display_name: str
    base_url: str | None = None
    api_key: str | None = None
    enabled: bool = True
    models: list[LlmModelConfig] = Field(default_factory=list)
    created_at: str = Field(default_factory=utc_now_iso)
    updated_at: str = Field(default_factory=utc_now_iso)

    @field_validator("id", "kind", "display_name")
    @classmethod
    def validate_text(cls, value: str) -> str:
        normalized = normalize_non_empty(value)
        if normalized is None:
            raise ValueError("value must be a non-empty string")
        return normalized

    @field_validator("api_key", "base_url")
    @classmethod
    def normalize_optional_text(cls, value: str | None) -> str | None:
        return normalize_non_empty(value)

    def redacted(self) -> dict[str, Any]:
        payload = self.model_dump(mode="json", exclude={"api_key"})
        payload["has_api_key"] = bool(self.api_key)
        return payload


class LlmProviderCreateRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    kind: ProviderKind
    id: str | None = None
    display_name: str | None = None
    base_url: str | None = None
    api_key: str | None = None
    enabled: bool = True
    models: list[LlmModelConfig] = Field(default_factory=list)

    @field_validator("kind")
    @classmethod
    def validate_kind(cls, value: str) -> str:
        normalized = normalize_non_empty(value)
        if normalized is None:
            raise ValueError("kind must be a non-empty string")
        return normalized


class LlmProviderUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    display_name: str | None = None
    base_url: str | None = None
    api_key: str | None = None
    enabled: bool | None = None


class LlmModelCreateRequest(BaseModel):
    image_assistance_model_id: str | None = None

    model_config = ConfigDict(extra="ignore")

    model_name: str
    llm_id: str | None = None
    display_name: str | None = None
    context_length: int | None = Field(default=None, gt=0)
    enabled: bool = True
    supports_reasoning: bool = False
    reasoning_levels: list[str] | None = None
    supports_image_input: bool = False
    supports_document_input: bool = False
    supports_multiple_system_messages: bool = True


class LlmModelUpdateRequest(BaseModel):
    image_assistance_model_id: str | None = None

    model_config = ConfigDict(extra="ignore")

    display_name: str | None = None
    context_length: int | None = Field(default=None, gt=0)
    enabled: bool | None = None
    supports_reasoning: bool | None = None
    reasoning_levels: list[str] | None = None
    supports_image_input: bool | None = None
    supports_document_input: bool | None = None
    supports_multiple_system_messages: bool | None = None


class LlmModelBulkDeleteRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    # None (or omitted) removes every model on the provider; a list removes just those llm_ids.
    llm_ids: list[str] | None = None


class ModelPricing(BaseModel):
    """Approximate, display-only model pricing in USD per 1M tokens."""

    model_config = ConfigDict(extra="ignore")

    input_per_mtok: float | None = None
    output_per_mtok: float | None = None
    source: Literal["openrouter", "litellm"]


class DiscoveredLlmModel(BaseModel):
    model_config = ConfigDict(extra="ignore")

    model_name: str
    display_name: str | None = None
    context_length: int | None = Field(default=None, gt=0)
    pricing: ModelPricing | None = None


class LlmProviderResponse(BaseModel):
    model_config = ConfigDict(extra="ignore")

    id: str
    kind: ProviderKind
    display_name: str
    base_url: str | None = None
    enabled: bool = True
    has_api_key: bool = False
    readonly: bool = False
    runtime_managed: bool = False
    incognito: bool = False
    icon_key: str | None = None
    brand_color: str | None = None
    unavailable_reason: str | None = None
    models: list[dict[str, Any]] = Field(default_factory=list)


class LlmDiscoveryResponse(BaseModel):
    provider_id: str
    models: list[DiscoveredLlmModel]
