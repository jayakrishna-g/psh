#!/usr/bin/env python3
"""Build the ``cairnly-ripgrep`` wheels from official ripgrep release binaries.

The local runtime bundles ripgrep for the console ``grep`` tool. Without it,
grep falls back to a pure-Python walk that takes tens of seconds on a real
checkout, and most Windows hosts have no ``rg``. Each wheel holds one
BurntSushi/ripgrep release binary, unmodified, as a wheel script, the way
shfmt-py ships shfmt: installers put it next to the interpreter
(``<venv>/bin/rg``, ``Scripts\\rg.exe`` on Windows), where
``local_runtime.harness.local_files`` looks for it.

Every archive is pinned by its sha256 below, which matches the ``.sha256``
file and GitHub's asset digest on the release page. A mismatch stops the
build. The wheels are reproducible: same archives in, same bytes out.

    python3 -I scripts/build-ripgrep-wheels.py --out dist/cairnly-ripgrep
    uv publish --publish-url "$PYPI_PUBLISH_URL" dist/cairnly-ripgrep/*.whl

Then reference the uploaded URLs in ``apps/runtime/pyproject.toml``
(``[tool.uv.sources] cairnly-ripgrep``) and re-lock. Stdlib only.

To move to a new ripgrep release, update ``RIPGREP_VERSION`` and every
``sha256`` from the release's ``.sha256`` files, rebuild and re-upload. To
rebuild the same release (packaging fix), bump ``WHEEL_VERSION`` to
``<version>.post1``: package indexes do not let an uploaded file be replaced.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import io
import sys
import tarfile
import urllib.request
import zipfile
from dataclasses import dataclass
from pathlib import Path

RIPGREP_VERSION = "15.2.0"
WHEEL_VERSION = RIPGREP_VERSION
DIST_NAME = "cairnly-ripgrep"
RELEASE_URL = f"https://github.com/BurntSushi/ripgrep/releases/download/{RIPGREP_VERSION}"
#: Release day; every zip entry gets this timestamp so rebuilds are byte-identical.
_ZIP_DATE = (2026, 7, 15, 0, 0, 0)
_LICENSE_FILES = ("COPYING", "LICENSE-MIT", "UNLICENSE")


@dataclass(frozen=True)
class Target:
    """One runtime platform: which release archive feeds which wheel."""

    triple: str
    archive_ext: str
    sha256: str
    #: Wheel platform tags. The Linux binaries are static (musl), so they run
    #: on any glibc the runtime supports (2.17+) and on musl hosts too.
    platform_tags: tuple[str, ...]
    binary: str = "rg"

    @property
    def archive(self) -> str:
        return f"ripgrep-{RIPGREP_VERSION}-{self.triple}{self.archive_ext}"


#: The platform keys ``build-runtime-pyapp.mjs`` builds the runtime for.
TARGETS: dict[str, Target] = {
    "darwin-arm64": Target(
        "aarch64-apple-darwin",
        ".tar.gz",
        "3750b2e93f37e0c692657da574d7019a101c0084da05a790c83fd335bad973e4",
        ("macosx_11_0_arm64",),
    ),
    "darwin-x64": Target(
        "x86_64-apple-darwin",
        ".tar.gz",
        "af7825fcc69a2afc7a7aea55fc9af90e26421d8f20fe59df32e233c0b8a231c1",
        ("macosx_10_12_x86_64",),
    ),
    "linux-arm64": Target(
        "aarch64-unknown-linux-musl",
        ".tar.gz",
        "800b1e7206afe799dfb5a6901f23147cfaabe0e52210538100f61e86e1740915",
        ("manylinux_2_17_aarch64", "manylinux2014_aarch64", "musllinux_1_1_aarch64"),
    ),
    "linux-x64": Target(
        "x86_64-unknown-linux-musl",
        ".tar.gz",
        "33e15bcf1624b25cdd2a55813a47a2f95dbe126268203e76aa6a585d1e7b149c",
        ("manylinux_2_17_x86_64", "manylinux2014_x86_64", "musllinux_1_1_x86_64"),
    ),
    "win32-x64": Target(
        "x86_64-pc-windows-msvc",
        ".zip",
        "71b2fef860abe467217a538ff31de02f5258807c0129f771846f87bd029aafc5",
        ("win_amd64",),
        binary="rg.exe",
    ),
}


class BuildError(RuntimeError):
    """An archive is missing, altered, or not laid out as expected."""


def _fetch(target: Target, archives: Path | None) -> bytes:
    if archives is not None:
        path = archives / target.archive
        if not path.is_file():
            raise BuildError(f"{path} is missing")
        data = path.read_bytes()
    else:
        url = f"{RELEASE_URL}/{target.archive}"
        print(f"downloading {url}", file=sys.stderr)
        with urllib.request.urlopen(url, timeout=120) as response:
            data = response.read()
    digest = hashlib.sha256(data).hexdigest()
    if digest != target.sha256:
        raise BuildError(f"{target.archive}: sha256 {digest}, expected {target.sha256}")
    return data


def _members(target: Target, data: bytes) -> dict[str, bytes]:
    """The binary and license files, read straight from the archive."""
    prefix = f"ripgrep-{RIPGREP_VERSION}-{target.triple}/"
    wanted = {prefix + name: name for name in (target.binary, *_LICENSE_FILES)}
    found: dict[str, bytes] = {}
    if target.archive_ext == ".zip":
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            for member, name in wanted.items():
                if member in archive.namelist():
                    found[name] = archive.read(member)
    else:
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
            for info in archive.getmembers():
                name = wanted.get(info.name)
                handle = archive.extractfile(info) if name and info.isfile() else None
                if handle is not None:
                    found[name] = handle.read()
    missing = sorted(set(wanted.values()) - set(found))
    if missing:
        raise BuildError(f"{target.archive}: missing {', '.join(missing)}")
    return found


def _record_hash(data: bytes) -> str:
    digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=")
    return "sha256=" + digest.decode("ascii")


def _metadata(target: Target, binary_sha256: str) -> str:
    license_lines = "".join(f"License-File: {name}\n" for name in _LICENSE_FILES)
    return (
        "Metadata-Version: 2.4\n"
        f"Name: {DIST_NAME}\n"
        f"Version: {WHEEL_VERSION}\n"
        f"Summary: ripgrep {RIPGREP_VERSION} (rg), the official release binary, for the Cairnly local runtime\n"
        "Project-URL: Source, https://github.com/BurntSushi/ripgrep\n"
        f"Project-URL: Release, https://github.com/BurntSushi/ripgrep/releases/tag/{RIPGREP_VERSION}\n"
        "License-Expression: Unlicense OR MIT\n"
        f"{license_lines}"
        "Description-Content-Type: text/markdown\n"
        "\n"
        f"The unmodified `{target.binary}` from the official ripgrep {RIPGREP_VERSION} "
        f"release, installed as a wheel script.\n\n"
        f"- archive: `{target.archive}`\n"
        f"- archive sha256: `{target.sha256}`\n"
        f"- {target.binary} sha256: `{binary_sha256}`\n\n"
        "Built by `scripts/build-ripgrep-wheels.py`.\n"
    )


def _wheel_file(target: Target) -> str:
    tags = "".join(f"Tag: py3-none-{tag}\n" for tag in target.platform_tags)
    return (
        "Wheel-Version: 1.0\n"
        "Generator: cairnly build-ripgrep-wheels.py\n"
        "Root-Is-Purelib: false\n"
        f"{tags}"
    )


def wheel_name(target: Target) -> str:
    stem = DIST_NAME.replace("-", "_")
    return f"{stem}-{WHEEL_VERSION}-py3-none-{'.'.join(target.platform_tags)}.whl"


def build_wheel(target: Target, archive: bytes, out_dir: Path) -> Path:
    members = _members(target, archive)
    stem = f"{DIST_NAME.replace('-', '_')}-{WHEEL_VERSION}"
    dist_info = f"{stem}.dist-info"
    binary = members[target.binary]
    # (path in the wheel, bytes, unix mode); RECORD comes last.
    entries: list[tuple[str, bytes, int]] = [
        (f"{stem}.data/scripts/{target.binary}", binary, 0o755),
        *((f"{dist_info}/licenses/{name}", members[name], 0o644) for name in _LICENSE_FILES),
        (
            f"{dist_info}/METADATA",
            _metadata(target, hashlib.sha256(binary).hexdigest()).encode(),
            0o644,
        ),
        (f"{dist_info}/WHEEL", _wheel_file(target).encode(), 0o644),
    ]
    record = "".join(f"{path},{_record_hash(data)},{len(data)}\n" for path, data, _ in entries)
    record += f"{dist_info}/RECORD,,\n"
    entries.append((f"{dist_info}/RECORD", record.encode(), 0o644))

    out_dir.mkdir(parents=True, exist_ok=True)
    path = out_dir / wheel_name(target)
    with zipfile.ZipFile(path, "w") as wheel:
        for name, data, mode in entries:
            info = zipfile.ZipInfo(name, date_time=_ZIP_DATE)
            info.create_system = 3  # unix, so installers honor the mode bits
            info.external_attr = (0o100000 | mode) << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            wheel.writestr(info, data, compresslevel=9)
    return path


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--out", type=Path, required=True, help="directory for the wheels")
    parser.add_argument(
        "--archives",
        type=Path,
        help="directory with the release archives already downloaded (default: download)",
    )
    parser.add_argument(
        "--target",
        action="append",
        choices=sorted(TARGETS),
        help="platform key to build (repeatable; default: all)",
    )
    args = parser.parse_args(argv)
    try:
        for key in args.target or list(TARGETS):
            target = TARGETS[key]
            path = build_wheel(target, _fetch(target, args.archives), args.out)
            data = path.read_bytes()
            print(f"{key}\t{path.name}\t{len(data)}\tsha256:{hashlib.sha256(data).hexdigest()}")
    except BuildError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
