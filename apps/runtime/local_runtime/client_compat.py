"""Client/runtime compatibility checks for HTTP and Socket.IO clients."""

from __future__ import annotations

from dataclasses import dataclass

from local_runtime.release_versions import release_versions_equal
from local_runtime.settings import VARIANT
from local_runtime.version import get_runtime_version

CLIENT_NAME_HEADER = "x-cairnly-client-name"
CLIENT_VERSION_HEADER = "x-cairnly-client-version"
CLIENT_VARIANT_HEADER = "x-cairnly-client-variant"


@dataclass(frozen=True)
class CompatibilityError:
    client: str
    client_version: str | None
    runtime_version: str
    required: str

    def envelope(self) -> dict[str, object]:
        display_client = {
            "desktop": "desktop app",
            "cli": "CLI",
            "vscode-extension": "VS Code extension",
        }.get(self.client, self.client)
        return {
            "error": "client_version_incompatible",
            "client": self.client,
            "client_version": self.client_version,
            "runtime_version": self.runtime_version,
            "required": self.required,
            "message": f"Your Cairnly {display_client} is out of date. Update to continue.",
        }


@dataclass(frozen=True)
class VariantCompatibilityError:
    client: str
    client_variant: str | None
    runtime_variant: str

    def envelope(self) -> dict[str, object]:
        return {
            "error": "client_variant_incompatible",
            "client": self.client,
            "client_variant": self.client_variant,
            "runtime_variant": self.runtime_variant,
            "required": self.runtime_variant,
            "message": "This Cairnly client is connected to the wrong runtime variant. Update or repair to continue.",
        }


def check_client_compatibility(
    *,
    client_name: str | None,
    client_version: str | None,
    client_variant: str | None = None,
) -> CompatibilityError | VariantCompatibilityError | None:
    """Return an error when a Cairnly client is incompatible with this runtime.

    Requests without explicit client metadata are treated as legacy/test
    traffic during the migration. Product clients set these headers through
    cairnly-runtime-bindings and are subject to exact-release matching for v1.
    """
    if not client_name and not client_version and not client_variant:
        return None

    runtime_variant = VARIANT.get("variant", "prod")
    name = client_name or "unknown-client"
    if client_variant and client_variant != runtime_variant:
        return VariantCompatibilityError(
            client=name,
            client_variant=client_variant,
            runtime_variant=runtime_variant,
        )

    runtime_version = get_runtime_version()
    if not client_version or not release_versions_equal(client_version, runtime_version):
        return CompatibilityError(
            client=name,
            client_version=client_version,
            runtime_version=runtime_version,
            required=runtime_version,
        )
    return None
