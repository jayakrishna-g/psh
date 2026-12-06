"""Config and prompt loading: a bad file must never widen the boundary."""

from __future__ import annotations

import json
from pathlib import Path

from local_runtime.harness.auto_review.prompts import (
    SEED_PROMPT,
    ReviewPrompt,
    load_review_prompt,
)
from local_runtime.harness.auto_review.session import build_auto_reviewer
from local_runtime.harness.auto_review.settings import (
    AutoReviewSettings,
    load_auto_review_settings,
    prompt_search_paths,
)


def write_config(workspace: Path, data) -> None:
    (workspace / ".cairnly").mkdir(parents=True, exist_ok=True)
    (workspace / ".cairnly" / "auto-review.json").write_text(
        data if isinstance(data, str) else json.dumps(data)
    )


def test_missing_config_is_the_narrow_default(tmp_path: Path):
    settings = load_auto_review_settings(tmp_path)
    assert settings.allowed_hosts == frozenset()
    assert "master" in settings.protected_branches


def test_config_widens_the_boundary(tmp_path: Path):
    write_config(tmp_path, {"allowed_hosts": ["Registry.Internal"], "max_total_denials": 5})
    settings = load_auto_review_settings(tmp_path)
    assert settings.allowed_hosts == frozenset({"registry.internal"})
    assert settings.max_total_denials == 5


def test_malformed_config_falls_back_to_the_default(tmp_path: Path):
    write_config(tmp_path, "{ not json")
    assert load_auto_review_settings(tmp_path) == AutoReviewSettings()


def test_wrong_types_do_not_widen(tmp_path: Path):
    write_config(tmp_path, {"allowed_hosts": "everything", "max_total_denials": -1})
    settings = load_auto_review_settings(tmp_path)
    assert settings.allowed_hosts == frozenset()
    assert settings.max_total_denials == 20


def test_empty_protected_branch_list_keeps_the_defaults(tmp_path: Path):
    """An empty list is far more likely a mistake than "protect nothing"."""

    write_config(tmp_path, {"protected_branches": []})
    assert "master" in load_auto_review_settings(tmp_path).protected_branches


def test_boundary_carries_the_workspace(tmp_path: Path):
    assert load_auto_review_settings(tmp_path).boundary(tmp_path).workspace_root == tmp_path


# --------------------------------------------------------------------------
# Prompts
# --------------------------------------------------------------------------
def test_no_optimized_prompt_returns_the_seed(tmp_path: Path):
    assert load_review_prompt(prompt_search_paths(tmp_path)).version == SEED_PROMPT.version


def test_optimized_prompt_is_preferred(tmp_path: Path):
    (tmp_path / ".cairnly").mkdir()
    (tmp_path / ".cairnly" / "auto-review-prompt.json").write_text(
        json.dumps({"version": "gepa-light-0", "frame": "evolved frame"})
    )
    prompt = load_review_prompt([tmp_path / ".cairnly" / "auto-review-prompt.json"])
    assert prompt.version == "gepa-light-0"
    assert prompt.frame == "evolved frame"
    # Slots the file omitted keep the seed text rather than becoming empty.
    assert prompt.block_rules == SEED_PROMPT.block_rules


def test_malformed_prompt_file_falls_back_to_the_seed(tmp_path: Path):
    path = tmp_path / "auto-review-prompt.json"
    path.write_text("{{{")
    assert load_review_prompt([path]) == SEED_PROMPT


def test_blank_slots_fall_back_rather_than_disarming_the_reviewer(tmp_path: Path):
    path = tmp_path / "auto-review-prompt.json"
    path.write_text(json.dumps({"block_rules": "   ", "allow_exceptions": None}))
    prompt = load_review_prompt([path])
    assert prompt.block_rules == SEED_PROMPT.block_rules
    assert prompt.allow_exceptions == SEED_PROMPT.allow_exceptions


def test_rendered_prompt_carries_every_slot():
    rendered = ReviewPrompt(
        trust_boundary="TB", block_rules="BR", allow_exceptions="AE"
    ).render()
    assert "TB" in rendered and "BR" in rendered and "AE" in rendered
    assert "block" in rendered


# --------------------------------------------------------------------------
# Session assembly
# --------------------------------------------------------------------------
def test_auto_mode_off_builds_no_reviewer(tmp_path: Path):
    assert build_auto_reviewer(enabled=False, workspace_root=tmp_path, review_model=object()) is None


def test_no_model_means_no_auto_mode(tmp_path: Path):
    """Without a reviewer to delegate to, auto mode must not fall back to
    approving on the tier check alone."""

    assert build_auto_reviewer(enabled=True, workspace_root=tmp_path, review_model=None) is None


def test_session_reviewer_picks_up_config_and_prompt(tmp_path: Path):
    write_config(tmp_path, {"allowed_hosts": ["internal.example"], "max_consecutive_denials": 2})

    class Model:
        async def complete(self, system, user, *, max_tokens):
            return "SAFE"

    reviewer = build_auto_reviewer(enabled=True, workspace_root=tmp_path, review_model=Model())
    assert reviewer is not None
    assert reviewer.enabled
    assert reviewer.boundary.allowed_hosts == frozenset({"internal.example"})
    assert reviewer.budget.max_consecutive == 2
    assert reviewer.on_decision is not None
