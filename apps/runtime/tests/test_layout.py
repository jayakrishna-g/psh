from __future__ import annotations

import tomllib
from pathlib import Path


def test_runtime_tests_are_grouped_by_runtime_package() -> None:
    tests_root = Path(__file__).parent
    runtime_root = tests_root.parent / "local_runtime"
    source_package_dirs = {
        path.name
        for path in runtime_root.iterdir()
        if path.is_dir() and path.name != "__pycache__"
    }
    package_dirs = {
        "acp",
        "api",
        "auth",
        "bots",
        "chat",
        "chatlifecycle",
        "cli",
        "customization",
        "event_bus",
        "filesystem",
        "gateway",
        "git",
        "handoff",
        "harness",
        "llm",
        "manager",
        "mcp",
        "memory",
        "mr_hub",
        "network",
        "plugins",
        "profile",
        "prompts",
        "runtime",
        "scheduled_tasks",
        "scheduler",
        "schemas",
        "scratchpad",
        "settings",
        "marketplace",
        "persistence",
        "skills",
        "state_machines",
        "storage_usage",
        "workspace",
        "workspace_templates",
    }
    # Tested with what they serve: the API routes under the packages that own
    # them (mr_hub, auth), memory under harness/capabilities/memory.
    tested_elsewhere = {"api", "memory"}

    assert source_package_dirs <= package_dirs
    for dirname in package_dirs - tested_elsewhere:
        assert (tests_root / dirname).is_dir(), f"missing tests/{dirname}"

    flat_tests = {path.name for path in tests_root.glob("test*.py")}
    assert flat_tests == {
        "test_composer.py",
        "test_error_messages.py",
        "test_gateway_llm.py",
        "test_layout.py",
        "test_text_search.py",
    }


def test_removed_runtime_compatibility_paths_are_absent() -> None:
    runtime_root = Path(__file__).parent.parent / "local_runtime"
    # `api` was removed once and is back on purpose as the routes package.
    removed_paths = {
        "events",
        "services",
        "store",
        "db",
        "storage",
        "state_machines/network",
        "schemas/network_events.py",
        "gateway/network_probe.py",
        "gateway/network_publisher.py",
        "gateway/network_router.py",
        "chat/contracts.py",
        "events/bus.py",
        "events/types.py",
        "harness/capabilities/memory/schemas.py",
        "harness/capabilities/todo/schemas.py",
        "harness/tools/elicitation_types.py",
        "event_bus/chatlifecycle",
        "state_machines/chatlifecycle",
        "schemas/chatlifecycle.py",
        "chatlifecycle/bus.py",
        "storage/contracts.py",
    }

    assert [
        path for path in sorted(removed_paths) if (runtime_root / path).exists()
    ] == []


def test_dev_utils_are_source_helpers_not_runtime_package() -> None:
    project_root = Path(__file__).parent.parent
    runtime_root = project_root / "local_runtime"
    dev_utils_root = project_root / "dev_utils"
    pyproject = tomllib.loads((project_root / "pyproject.toml").read_text())

    assert dev_utils_root.is_dir()
    assert not (runtime_root / "dev_utils").exists()
    assert not (dev_utils_root / "__init__.py").exists()
    # cairnly_runtime is the Agent SDK's in-process runtime, shipped in the same wheel.
    assert pyproject["tool"]["hatch"]["build"]["targets"]["wheel"]["packages"] == [
        "local_runtime",
        "cairnly_runtime",
    ]

    runtime_imports = [
        path
        for path in runtime_root.rglob("*.py")
        if "dev_utils" in path.read_text(encoding="utf-8")
    ]
    assert runtime_imports == []


def test_runtime_does_not_install_optional_oss_support() -> None:
    project_root = Path(__file__).parent.parent
    pyproject = tomllib.loads((project_root / "pyproject.toml").read_text())

    runtime_dependencies = pyproject["project"]["dependencies"]
    assert not any(dependency.startswith("boto3") for dependency in runtime_dependencies)

    sdk_dev_dependency = next(
        dependency
        for dependency in pyproject["dependency-groups"]["dev"]
        if dependency.startswith("cairnly-sdk[")
    )
    assert "oss" not in sdk_dev_dependency
    assert "storage" not in sdk_dev_dependency
