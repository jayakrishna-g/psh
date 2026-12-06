"""Worker isolation for the explicitly parallel Runtime CI suites."""

import os
import re
from pathlib import Path

import pytest


@pytest.hookimpl(tryfirst=True)
def pytest_load_initial_conftests(early_config, parser, args):
    """Set paths before conftests or collected modules import Runtime settings."""
    worker = os.environ.get("PYTEST_XDIST_WORKER")
    if worker is None:
        return
    root = os.environ.get("RUNTIME_TEST_ROOT")
    if not root or not Path(root).is_absolute() or not re.fullmatch(r"gw\d+", worker):
        raise pytest.UsageError("Parallel Runtime tests require an absolute RUNTIME_TEST_ROOT and local worker id")
    base = Path(root) / "workers" / worker
    for key, leaf in {
        "CAIRNLY_HOME": "home",
        "CAIRNLY_RUNTIME_HOME": "runtime",
        "CAIRNLY_DATA_DIR": "data",
        "CAIRNLY_LOG_DIR": "logs",
        "CAIRNLY_RUNTIME_LOG_DIR": "runtime-logs",
    }.items():
        os.environ[key] = str(base / leaf)
