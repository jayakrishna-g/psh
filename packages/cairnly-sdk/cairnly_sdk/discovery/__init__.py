"""Service discovery client for resolving infra-service URLs.

Consumers use only ``REGISTRY_URL`` as the bootstrap URL and don't talk to
per-service URL env vars themselves -- they ask the registry. The registry is
the single source of truth (Phase 1: a hardcoded YAML; Phase 2: a service mesh).

Bootstrap entry point is ``REGISTRY_URL`` -- one env var to find the
registry; everything else gets resolved through it.

    from cairnly_sdk.discovery import ServiceLocator, get_default_locator

    locator = get_default_locator()           # uses Settings.registry_url
    api_gateway = await locator.resolve("api-gateway")

For sync startup paths::

    from cairnly_sdk.discovery import SyncServiceLocator
    marketplace_url = SyncServiceLocator(registry_url).resolve("marketplace")
"""

from .errors import ServiceNotFound
from .locator import ServiceLocator, get_default_locator, set_default_locator
from .resolver import UrlResolver, make_url_resolver
from .sync import SyncServiceLocator

__all__ = [
    "ServiceLocator",
    "ServiceNotFound",
    "SyncServiceLocator",
    "UrlResolver",
    "get_default_locator",
    "make_url_resolver",
    "set_default_locator",
]
