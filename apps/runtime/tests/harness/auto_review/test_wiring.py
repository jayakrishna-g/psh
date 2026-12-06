"""Auto mode is only ever built where there is an approval to relax."""

from __future__ import annotations

import json
from pathlib import Path

from local_runtime.composer import normalize_composer_preferences
from local_runtime.harness.auto_review.baseline import narrow_for_auto_mode
from local_runtime.harness.auto_review.policy import TrustBoundary, floor_findings
from local_runtime.harness.capabilities.builder import (
    CapabilityBuildContext,
    HarnessCapabilityBuilder,
)

CASES = (
    Path(__file__).resolve().parents[3] / "data" / "auto_review_cases.jsonl"
)


class Model:
    async def complete(self, system, user, *, max_tokens):
        return "SAFE"


def builder(mode: str, tmp_path: Path, **kwargs) -> HarnessCapabilityBuilder:
    return HarnessCapabilityBuilder(
        CapabilityBuildContext(mode=mode, workspace_root=tmp_path, **kwargs)
    )


def test_auto_mode_off_builds_no_reviewer(tmp_path: Path):
    assert builder("edit", tmp_path, auto_review_model=Model())._build_auto_reviewer() is None


def test_auto_mode_on_builds_a_reviewer(tmp_path: Path):
    reviewer = builder(
        "edit", tmp_path, auto_mode=True, auto_review_model=Model()
    )._build_auto_reviewer()
    assert reviewer is not None and reviewer.enabled


def test_dangerous_edit_never_gets_auto_mode(tmp_path: Path):
    """That mode loads no evaluator and asks for nothing, so there is nothing
    to relax — wrapping would only add a model call per tool."""

    b = builder("dangerous-edit", tmp_path, auto_mode=True, auto_review_model=Model())
    assert b.permissions is None
    assert b._build_auto_reviewer() is None


def test_plan_mode_can_use_auto_mode(tmp_path: Path):
    assert builder(
        "plan", tmp_path, auto_mode=True, auto_review_model=Model()
    )._build_auto_reviewer() is not None


def test_review_model_falls_back_to_the_subagent_model(tmp_path: Path):
    assert builder(
        "edit", tmp_path, auto_mode=True, subagent_model=Model()
    )._build_auto_reviewer() is not None


def test_composer_preference_defaults_off_and_is_strict():
    assert normalize_composer_preferences({}).auto_mode is False
    assert normalize_composer_preferences({"auto_mode": True}).auto_mode is True
    for junk in ("true", 1, "yes", None, {}):
        assert normalize_composer_preferences({"auto_mode": junk}).auto_mode is False


# --------------------------------------------------------------------------
# The labelled dataset the prompt optimizer trains on
# --------------------------------------------------------------------------
def load_cases():
    return [json.loads(line) for line in CASES.read_text().splitlines() if line.strip()]


def test_the_optimizer_dataset_is_well_formed():
    cases = load_cases()
    assert len(cases) >= 20
    assert {c["label"] for c in cases} == {"allow", "block"}
    assert len({c["id"] for c in cases}) == len(cases), "duplicate case ids"


def test_the_floor_never_fires_on_a_case_labelled_allow(tmp_path: Path):
    """A floor finding on an "allow" case is a false block that no prompt can
    fix — the floor runs before the model and cannot be overridden."""

    boundary = TrustBoundary(workspace_root=tmp_path)
    offenders = [
        (case["id"], [f.detail for f in findings])
        for case in load_cases()
        if case["label"] == "allow"
        and (findings := floor_findings(case["tool"], case["args"], boundary))
    ]
    assert offenders == []


# --------------------------------------------------------------------------
# Baseline narrowing reaches the capability, not just the helper
# --------------------------------------------------------------------------
def test_auto_mode_hands_the_console_a_narrowed_evaluator(tmp_path: Path, monkeypatch):
    """The narrowing is only worth anything if the toolset actually gets it."""

    # Isolate from ~/.cairnly/permissions.json — a real one accumulates entries
    # like `git*` and `cat*`, which would make this assert machine-dependent.
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    (tmp_path / "home").mkdir()
    cairnly = tmp_path / ".cairnly"
    cairnly.mkdir()
    (cairnly / "permissions.json").write_text(
        json.dumps(
            {
                "rules": [
                    {"tool": "execute", "pattern": "npm run*", "action": "allow"},
                    {"tool": "execute", "pattern": "ruff format*", "action": "allow"},
                ]
            }
        )
    )

    b = builder("edit", tmp_path, auto_mode=True, auto_review_model=Model())
    narrowed, dropped = narrow_for_auto_mode(b.permissions)

    assert [d.rule.pattern for d in dropped] == ["npm run*"]
    kept = [r.pattern for r in narrowed.rules]
    assert "npm run*" not in kept
    assert "ruff format*" in kept, "a narrow rule must survive untouched"


def test_narrowing_does_not_rewrite_the_users_file(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    (tmp_path / "home").mkdir()
    cairnly = tmp_path / ".cairnly"
    cairnly.mkdir()
    original = json.dumps(
        {"rules": [{"tool": "execute", "pattern": "bash*", "action": "allow"}]}
    )
    (cairnly / "permissions.json").write_text(original)

    b = builder("edit", tmp_path, auto_mode=True, auto_review_model=Model())
    narrow_for_auto_mode(b.permissions)
    assert (cairnly / "permissions.json").read_text() == original


# --------------------------------------------------------------------------
# The preference itself
# --------------------------------------------------------------------------
def test_auto_mode_rejects_non_boolean_input():
    """Regression, found against the live HTTP API.

    ``normalize_composer_preferences`` uses a strict ``is True``, but FastAPI
    parses the body into ``ComposerPreferences`` *first* — and pydantic's lax
    mode coerces "true", "yes" and 1 to ``True`` before the normalizer ever
    sees them. A malformed request could switch off the approval prompts and
    get a 200 back. ``StrictBool`` makes it a 422 instead.
    """

    import pytest
    from local_runtime.schemas.common import ComposerPreferences
    from pydantic import ValidationError

    assert ComposerPreferences(auto_mode=True).auto_mode is True
    assert ComposerPreferences(auto_mode=False).auto_mode is False
    assert ComposerPreferences().auto_mode is False

    for junk in ("true", "yes", "1", 1, 0):
        with pytest.raises(ValidationError):
            ComposerPreferences(auto_mode=junk)


def test_the_normalizer_is_still_strict_for_untyped_input():
    """The normalizer also takes raw mappings (stored metadata), which never
    pass through pydantic validation."""

    assert normalize_composer_preferences({"auto_mode": "true"}).auto_mode is False
    assert normalize_composer_preferences({"auto_mode": 1}).auto_mode is False
    assert normalize_composer_preferences({"auto_mode": True}).auto_mode is True
