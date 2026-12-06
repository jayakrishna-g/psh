"""An artifact with its assets, packed the way a static site is.

- For a page that shows it: each asset as a ``data:`` URL, by the path the
  artifact references it by (``assets/logo.png``); the shared page builder
  (runtime-bindings ``artifact/assets.ts``) points the references at them.
- As a zip: the file at the top with ``assets/`` beside it, so it opens from
  disk as it renders in the app. Downloads put that in a folder named after
  the artifact; shares add a ``manifest.json`` (``cairnly.artifact-share/v1``).
"""

from __future__ import annotations

import base64
import io
import re
import zipfile
from typing import Any

from local_runtime.persistence.artifact.artifact_store import ArtifactFile, asset_media_type

# Fixed entry times keep a zip of the same files byte-for-byte the same.
_ZIP_DATE = (2026, 1, 1, 0, 0, 0)
_DATA_URL_RE = re.compile(r"^data:([\w.+-]+/[\w.+-]+);base64,([A-Za-z0-9+/=\s]*)$")


def data_url(media_type: str, data: bytes) -> str:
    return f"data:{media_type};base64,{base64.b64encode(data).decode('ascii')}"


def asset_data_urls(assets: dict[str, bytes]) -> dict[str, str]:
    """Assets (by ``assets/…`` path) as ``data:`` URLs; anything that is not an asset is dropped."""
    urls: dict[str, str] = {}
    for path, data in assets.items():
        media_type = asset_media_type(path)
        if media_type is not None:
            urls[path] = data_url(media_type, data)
    return urls


def assets_from_data_urls(urls: Any) -> dict[str, bytes]:
    """Assets back from ``data:`` URLs (a shared artifact's); malformed ones are dropped."""
    assets: dict[str, bytes] = {}
    if not isinstance(urls, dict):
        return assets
    for path, url in urls.items():
        if not isinstance(path, str) or not isinstance(url, str) or asset_media_type(path) is None:
            continue
        match = _DATA_URL_RE.fullmatch(url)
        if match is None:
            continue
        try:
            assets[path] = base64.b64decode(match.group(2), validate=False)
        except ValueError:
            continue
    return assets


def artifact_zip(
    artifact: ArtifactFile,
    assets: dict[str, bytes],
    *,
    folder: str | None = None,
    manifest: bytes | None = None,
) -> bytes:
    """The artifact's file and ``assets/`` as a zip, inside ``folder`` when given."""
    prefix = f"{folder}/" if folder else ""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:

        def add(name: str, data: bytes, *, compress: bool = True) -> None:
            info = zipfile.ZipInfo(prefix + name, date_time=_ZIP_DATE)
            info.compress_type = zipfile.ZIP_DEFLATED if compress else zipfile.ZIP_STORED
            info.external_attr = 0o644 << 16
            archive.writestr(info, data)

        if manifest is not None:
            add("manifest.json", manifest)
        add(artifact.path.name, (artifact.content or "").encode("utf-8"))
        for path in sorted(assets):
            # Images and fonts are compressed already, except SVG.
            add(path, assets[path], compress=path.lower().endswith(".svg"))
    return buffer.getvalue()
