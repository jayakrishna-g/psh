#!/usr/bin/env python3
"""Verify release configuration embedded in a built runtime wheel."""

from __future__ import annotations

import ast
import json
import os
import sys
import zipfile
from pathlib import Path

_EMBEDDED_MODULE = "local_runtime/_embedded_release.py"
_REQUIRED_VARIANT_FIELDS = frozenset(
    {
        "variant",
        "appName",
        "appId",
        "dataDir",
        "runtimeCommand",
        "cliCommand",
        "cliPackageName",
        "electronUpdateChannel",
    }
)
_REQUIRED_RELEASE_ENV: dict[str, tuple[str, ...]] = {
    "api_gateway_url": ("RUNTIME_API_GATEWAY_URL",),
    "registry_url": ("RUNTIME_REGISTRY_URL",),
    "supabase_url": ("RUNTIME_SUPABASE_URL", "SUPABASE_URL"),
    "supabase_anon_key": ("RUNTIME_SUPABASE_ANON_KEY", "SUPABASE_ANON_KEY"),
    "web_client_bff_url": ("WEB_CLIENT_BFF_URL",),
    "zod_mesh_secret": ("ZOD_MESH_SECRET",),
}


class VerificationError(RuntimeError):
    """The generated wheel does not contain the expected release config."""


def _first_env_value(names: tuple[str, ...]) -> str:
    for name in names:
        value = os.environ.get(name, "").strip()
        if value:
            return value
    return ""


def _expected_config() -> dict[str, str]:
    expected: dict[str, str] = {}
    for field_name, env_names in _REQUIRED_RELEASE_ENV.items():
        value = _first_env_value(env_names)
        if not value:
            raise VerificationError(
                f"release environment is missing required wheel config field {field_name}"
            )
        expected[field_name] = value
    return expected


def _expected_variant() -> dict[str, str]:
    variant_path = os.environ.get("ZOD_VARIANT_FILE", "").strip()
    if not variant_path:
        raise VerificationError("release environment is missing ZOD_VARIANT_FILE")
    path = Path(variant_path)
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as error:
        raise VerificationError(f"runtime variant manifest does not exist: {path}") from error
    except (OSError, json.JSONDecodeError) as error:
        raise VerificationError(f"runtime variant manifest is invalid: {path}") from error
    if not isinstance(payload, dict) or not all(
        isinstance(key, str) and isinstance(value, str) and value.strip()
        for key, value in payload.items()
    ):
        raise VerificationError(
            "runtime variant manifest must contain non-empty string keys and values"
        )
    missing = sorted(_REQUIRED_VARIANT_FIELDS - payload.keys())
    if missing:
        raise VerificationError(
            f"runtime variant manifest is missing required fields: {', '.join(missing)}"
        )
    return payload


def _embedded_mapping(source: str, assignment: str, label: str) -> dict[str, str]:
    try:
        module = ast.parse(source, filename=_EMBEDDED_MODULE)
    except SyntaxError as error:
        raise VerificationError("embedded release module is invalid Python") from error

    for statement in module.body:
        if not isinstance(statement, ast.Assign):
            continue
        if not any(
            isinstance(target, ast.Name) and target.id == assignment
            for target in statement.targets
        ):
            continue
        try:
            payload = ast.literal_eval(statement.value)
        except (TypeError, ValueError, SyntaxError) as error:
            raise VerificationError(f"{label} is not a literal mapping") from error
        if not isinstance(payload, dict) or not all(
            isinstance(key, str) and isinstance(value, str)
            for key, value in payload.items()
        ):
            raise VerificationError(f"{label} must contain string keys and values")
        return payload
    raise VerificationError(f"{label} assignment is missing")


def _verify_exact_mapping(
    embedded: dict[str, str],
    expected: dict[str, str],
    label: str,
) -> None:
    if set(embedded) != set(expected):
        missing = sorted(set(expected) - set(embedded))
        unexpected = sorted(set(embedded) - set(expected))
        details = []
        if missing:
            details.append(f"missing fields: {', '.join(missing)}")
        if unexpected:
            details.append(f"unexpected fields: {', '.join(unexpected)}")
        raise VerificationError(f"{label} fields do not match ({'; '.join(details)})")
    mismatched = sorted(key for key in expected if embedded[key] != expected[key])
    if mismatched:
        raise VerificationError(
            f"{label} values do not match release environment for: {', '.join(mismatched)}"
        )


def verify_runtime_wheel_config(wheel_path: Path) -> None:
    if not wheel_path.is_file():
        raise VerificationError(f"runtime wheel does not exist: {wheel_path}")
    try:
        with zipfile.ZipFile(wheel_path) as wheel:
            try:
                source = wheel.read(_EMBEDDED_MODULE).decode("utf-8")
            except KeyError as error:
                raise VerificationError(
                    f"runtime wheel is missing {_EMBEDDED_MODULE}"
                ) from error
    except zipfile.BadZipFile as error:
        raise VerificationError(f"runtime wheel is not a valid wheel archive: {wheel_path}") from error

    _verify_exact_mapping(
        _embedded_mapping(source, "EMBEDDED_RELEASE_CONFIG", "embedded release config"),
        _expected_config(),
        "embedded release config",
    )
    _verify_exact_mapping(
        _embedded_mapping(source, "EMBEDDED_VARIANT", "embedded runtime variant"),
        _expected_variant(),
        "embedded runtime variant",
    )


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("usage: verify-runtime-wheel-config.py <runtime-wheel.whl>", file=sys.stderr)
        return 2
    try:
        wheel_path = Path(argv[1]).resolve()
        verify_runtime_wheel_config(wheel_path)
    except VerificationError as error:
        print(f"runtime wheel config verification failed: {error}", file=sys.stderr)
        return 1
    print("runtime wheel embedded release config and variant verified")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
