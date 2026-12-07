"""Application configuration using Pydantic settings."""

import os
from pathlib import Path

from pydantic import field_validator, model_validator  # noqa: F401
from pydantic_settings import BaseSettings, SettingsConfigDict

_FRAMEWORK_ROOT = Path(__file__).resolve().parents[2]
_REPO_ROOT = _FRAMEWORK_ROOT.parent


class Settings(BaseSettings):
    """Application settings with environment variable support."""

    model_config = SettingsConfigDict(
        env_file=(_REPO_ROOT / "config" / "infra.env",),
        case_sensitive=False,
        extra="ignore",
        validate_assignment=True,
    )

    @model_validator(mode='before')
    @classmethod
    def filter_k8s_env_vars(cls, data: dict) -> dict:
        """Filter out Kubernetes auto-injected environment variables that conflict with our fields.
        
        Kubernetes automatically injects environment variables for services:
        - REDIS_PORT=tcp://10.96.17.13:6379 (full TCP URL)
        - REDIS_SERVICE_HOST=10.96.17.13
        - REDIS_SERVICE_PORT=6379
        
        We need to filter these out to avoid conflicts.
        """  # noqa: W293
        if isinstance(data, dict):
            # Remove K8s auto-injected REDIS_PORT which is tcp://IP:PORT format
            if 'redis_port' in data:
                val = data.get('redis_port')
                if isinstance(val, str) and val.startswith('tcp://'):
                    data.pop('redis_port', None)

        # Also check environment directly for case-insensitive matching
        for key in list(os.environ.keys()):
            if key.upper() == 'REDIS_PORT':
                val = os.environ.get(key, '')
                if val.startswith('tcp://'):
                    # Don't use this value - let it fall back to default or REDIS_URL
                    if 'redis_port' in data:
                        data.pop('redis_port', None)
                    break

        return data

    # Application
    app_name: str = "AI Assistant Framework"
    version: str = "1.0.0"
    debug: bool = False
    environment: str = "development"
    log_level: str = "DEBUG"

    # LLM Configuration
    anthropic_api_key: str | None = None
    openai_api_key: str | None = None
    default_model: str = "psh-coding"

    # Legacy LLM config
    llm_base_url: str | None = None
    llm_model_name: str | None = None

    # Redis Configuration (redis_url is primary, individual fields are fallback)
    redis_url: str = "redis://localhost:6379/0"
    redis_host: str | None = None
    redis_port: int | None = None  # Don't read REDIS_PORT — conflicts with K8s
    redis_password: str | None = None

    # API Gateway
    api_gateway_url: str = "http://localhost:8000"

    # Registry Service
    registry_url: str | None = None
    marketplace_url: str | None = None
    service_name: str | None = None
    psh_mesh_secret: str = ""

    # MCP Configuration
    mcp_server_url: str = "http://localhost:8000/mcp"

    # Template Configuration
    template_dir: Path = Path("templates")

    def validate(self) -> None:
        """Validate configuration and dependencies."""
        if not self.anthropic_api_key and not self.openai_api_key:
            # Try to use legacy config
            if self.llm_base_url and "openai" in self.llm_base_url.lower():
                # Assume it's OpenAI compatible, but we'll need an API key
                pass
            else:
                raise ValueError("Either ANTHROPIC_API_KEY or OPENAI_API_KEY must be provided")

        if not self.template_dir.exists():
            self.template_dir.mkdir(parents=True, exist_ok=True)

    @property
    def is_development(self) -> bool:
        """Check if running in development mode."""
        return self.environment.lower() == "development"

    @property
    def is_production(self) -> bool:
        """Check if running in production mode."""
        return self.environment.lower() == "production"
