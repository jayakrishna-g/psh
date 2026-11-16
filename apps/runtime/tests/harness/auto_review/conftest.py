"""Fixtures shared by the auto-review policy tests.

The policy tests were one file; they are now split by what they grade (tiers,
the command walk, workspace trust, egress) and these fixtures are what they all
need: a workspace to be inside of.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from local_runtime.harness.auto_review.policy import TrustBoundary


@pytest.fixture
def boundary(tmp_path: Path) -> TrustBoundary:
    return TrustBoundary(workspace_root=tmp_path)


@pytest.fixture
def boundary_with_script(tmp_path: Path) -> TrustBoundary:
    """A workspace that actually holds the script these commands name."""

    (tmp_path / "run.sh").write_text("#!/bin/sh\n")
    (tmp_path / "build").mkdir()
    return TrustBoundary(workspace_root=tmp_path)
