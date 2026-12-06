"""Data-driven integration scenarios.

Every ``test_cases/<name>/`` folder (at the runtime root) is one self-contained
end-to-end case:

    test_cases/<name>/
      main.yaml    # category + current user message + LLM script + expectations (+ description)
      turns.yaml   # optional — prior conversation ("old messages"), pre-seeded
      data/        # optional — files copied into the workspace .cairnly/ folder
      workspace/   # optional — files copied into the workspace root

Each runs through the real ``run_prompt`` pipeline. Add a case by adding a folder
with a ``main.yaml`` — no new Python. The ``category`` field becomes a pytest
marker, so a subset runs with e.g. ``pytest -m network`` or ``-m "tool or streaming"``
(categories are registered in pyproject.toml). See ``scenario.py`` for the schema.
"""

from __future__ import annotations

from pathlib import Path

import pytest
import yaml

from tests.integration.scenario import run_case

# Runtime root: tests/integration/test_scenarios.py -> parents[2] == apps/runtime
_TEST_CASES_DIR = Path(__file__).parents[2] / "test_cases"
_CASE_DIRS = sorted(
    p for p in _TEST_CASES_DIR.glob("*") if (p / "main.yaml").is_file()
)


def _case_params() -> list:
    params = []
    for case_dir in _CASE_DIRS:
        main = yaml.safe_load((case_dir / "main.yaml").read_text()) or {}
        category = main.get("category", "tool")
        # The category becomes a marker; unknown categories fail at collection
        # under --strict-markers (register new ones in pyproject.toml).
        params.append(
            pytest.param(case_dir, id=case_dir.name, marks=getattr(pytest.mark, category))
        )
    return params


@pytest.mark.parametrize("case_dir", _case_params())
async def test_scenario(case_dir: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path / "store"))
    await run_case(case_dir, tmp_path)


def test_case_dirs_exist() -> None:
    # Guard: the data-driven suite must actually discover case folders.
    assert _CASE_DIRS, f"no test_cases/*/main.yaml found under {_TEST_CASES_DIR}"
