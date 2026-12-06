"""Cairnly internal mesh primitives.

The mesh layer is the first-party service boundary. The desktop runtime signs
the actor context it sends to hosted services (BFF, MR Hub). The verifying
middleware stays for CairnlyService(mesh=True); the selective proxy lives with the
hosted services.
"""

from .client import CairnlyMeshClient
from .context import MeshActor, MeshAuthError, MeshIdentity, mesh
from .middleware import MeshContextMiddleware, MeshUserStateMiddleware
from .signing import (
    MESH_HEADER_PREFIX,
    build_mesh_headers,
    strip_mesh_headers,
    verify_mesh_headers,
)

__all__ = [
    "MESH_HEADER_PREFIX",
    "MeshActor",
    "MeshAuthError",
    "MeshContextMiddleware",
    "MeshIdentity",
    "MeshUserStateMiddleware",
    "CairnlyMeshClient",
    "build_mesh_headers",
    "mesh",
    "strip_mesh_headers",
    "verify_mesh_headers",
]
