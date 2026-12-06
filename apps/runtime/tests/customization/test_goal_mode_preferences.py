"""The budget and dials a goal starts with.

`customization.goal_mode` promises that nothing here can make a goal
unbounded: the round count has a ceiling and a token budget that is set has a
floor. That is the claim these pin, over the route the app actually calls, so
a regression in the bounds cannot ship quietly.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from local_runtime.chat.goal.models import CHECKIN_MINUTES, DEFAULT_MAX_ROUNDS
from local_runtime.customization.goal_mode import (
    MAX_MAX_ROUNDS,
    MIN_MAX_TOKENS,
    GoalModePreferences,
    GoalModePreferencesStore,
    goal_checkin_minutes,
    load_goal_mode_preferences,
)
from local_runtime.main import create_runtime_app

PATH = '/api/preferences/goal-mode'


def test_goal_mode_preferences_defaults_and_round_trip(runtime_settings):
    root = runtime_settings.resolved_data_dir
    with TestClient(create_runtime_app(runtime_settings)) as client:
        assert client.get(PATH).json() == {
            'max_rounds': DEFAULT_MAX_ROUNDS,
            'max_tokens': None,
            'checkin_minutes': CHECKIN_MINUTES,
        }
        response = client.put(PATH, json={
            'max_rounds': 40, 'max_tokens': 2_000_000, 'checkin_minutes': 15,
        })
        assert response.status_code == 200
        assert client.get(PATH).json() == {
            'max_rounds': 40, 'max_tokens': 2_000_000, 'checkin_minutes': 15,
        }
    assert load_goal_mode_preferences(root) == GoalModePreferences(
        max_rounds=40, max_tokens=2_000_000, checkin_minutes=15,
    )


@pytest.mark.parametrize('body', [
    {'max_rounds': 0},                       # below the floor
    {'max_rounds': MAX_MAX_ROUNDS + 1},      # past the ceiling
    {'max_rounds': True},                    # a bool is not a round count
    {'max_rounds': '24'},
    {'max_rounds': 24.5},
    {'max_tokens': MIN_MAX_TOKENS - 1},      # too small to cover one round
    {'max_tokens': 100_000_001},
    {'max_tokens': '2000000'},
    {'checkin_minutes': 0},                  # 0 is the env dial, not a setting
    {'checkin_minutes': 601},
    {'max_rounds': 24, 'surprise': 1},       # extra="forbid"
])
def test_goal_mode_preferences_reject_unbounded_or_malformed_values(runtime_settings, body):
    """The bounds are the safety property, so each one is refused explicitly."""

    with TestClient(create_runtime_app(runtime_settings)) as client:
        assert client.put(PATH, json=body).status_code == 422
        # And the refusal left the stored defaults alone.
        assert client.get(PATH).json()['max_rounds'] == DEFAULT_MAX_ROUNDS


def test_an_unreadable_file_falls_back_to_the_defaults(tmp_path: Path) -> None:
    """A goal must still be creatable when the file cannot be used."""

    (tmp_path / 'goal-mode-preferences.json').write_text('{ not json')

    assert load_goal_mode_preferences(tmp_path) == GoalModePreferences()


def test_the_checkin_interval_comes_from_the_environment(
    tmp_path: Path, monkeypatch: Any
) -> None:
    monkeypatch.setenv("CAIRNLY_GOAL_CHECKIN_MINUTES", "5")
    assert goal_checkin_minutes(tmp_path) == 5
    monkeypatch.setenv("CAIRNLY_GOAL_CHECKIN_MINUTES", "0")
    assert goal_checkin_minutes(tmp_path) == 0
    # Nonsense falls back rather than crashing a turn.
    monkeypatch.setenv("CAIRNLY_GOAL_CHECKIN_MINUTES", "soon")
    assert goal_checkin_minutes(tmp_path) == CHECKIN_MINUTES
    monkeypatch.delenv("CAIRNLY_GOAL_CHECKIN_MINUTES")
    assert goal_checkin_minutes(tmp_path) == CHECKIN_MINUTES


def test_the_checkin_interval_falls_back_to_the_configured_one(
    tmp_path: Path, monkeypatch: Any
) -> None:
    """The environment is the per-process override; Settings is the default.

    With nothing in the environment the configured interval applies, which is
    what makes the dial reachable without an env var -- there was no way to
    change it from the app at all before.
    """

    monkeypatch.delenv("CAIRNLY_GOAL_CHECKIN_MINUTES", raising=False)
    GoalModePreferencesStore(tmp_path).write(GoalModePreferences(checkin_minutes=7))

    assert goal_checkin_minutes(tmp_path) == 7

    # And the environment still wins when it says something.
    monkeypatch.setenv("CAIRNLY_GOAL_CHECKIN_MINUTES", "2")
    assert goal_checkin_minutes(tmp_path) == 2


def test_an_unreadable_preferences_file_falls_back_to_the_defaults(
    tmp_path: Path, monkeypatch: Any
) -> None:
    """A goal must still be creatable when the file cannot be used."""

    monkeypatch.delenv("CAIRNLY_GOAL_CHECKIN_MINUTES", raising=False)
    (tmp_path / "goal-mode-preferences.json").write_text("not json")

    assert goal_checkin_minutes(tmp_path) == CHECKIN_MINUTES
