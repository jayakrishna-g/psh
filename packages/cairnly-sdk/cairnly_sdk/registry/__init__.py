"""Registry client SDK.

The single entry point for registry-owned discovery, runtime status, and
manual liveness toggles. Catalog/internal marketplace APIs live in
``cairnly_sdk.marketplace``.

    from cairnly_sdk.registry import SimpleRegistryClient

    async with SimpleRegistryClient() as client:
        info = await client.discover("my_agent")

For sync startup paths that can't await, use `SyncRegistryClient`.
"""

from .core import RegistryHTTPClient
from .simple import SimpleRegistryClient
from .sync import SyncRegistryClient

RegistryClient = SimpleRegistryClient

__version__ = "1.1.0"

__all__ = [
    "RegistryClient",
    "RegistryHTTPClient",
    "SimpleRegistryClient",
    "SyncRegistryClient",
]
