import pytest
from fastapi.testclient import TestClient
from local_runtime.customization.auto_mode import (
    AutoModePreferences,
    AutoModePreferencesStore,
    question_timeout_for,
)
from local_runtime.main import create_runtime_app


def test_auto_question_preferences_default_off_and_persist(runtime_settings):
    """Unattended questions still wait by default, and an edit persists.

    The default stays off here. Turning it on is a decision about unattended
    questions and belongs in an MR about that one thing, not in a change about
    the command floor -- so this pins the shipped default rather than the
    behaviour someone might want next.
    """

    root = runtime_settings.resolved_data_dir
    with TestClient(create_runtime_app(runtime_settings)) as client:
        assert client.get('/api/preferences/auto-mode').json() == {
            'question_timeout_enabled': False, 'question_timeout_seconds': 300,
        }
        assert question_timeout_for(root, auto_mode=True) is None
        assert question_timeout_for(root, auto_mode=False) is None

        response = client.put('/api/preferences/auto-mode', json={
            'question_timeout_enabled': True, 'question_timeout_seconds': 120,
        })
        assert response.status_code == 200
    assert AutoModePreferencesStore(root).read().question_timeout_seconds == 120
    assert question_timeout_for(root, auto_mode=True) == 120
    assert question_timeout_for(root, auto_mode=False) is None


def test_turning_the_question_timeout_off_is_honoured_and_persists(runtime_settings):
    """Off is a real choice, not just the absence of the default."""

    root = runtime_settings.resolved_data_dir
    with TestClient(create_runtime_app(runtime_settings)) as client:
        response = client.put('/api/preferences/auto-mode', json={
            'question_timeout_enabled': False, 'question_timeout_seconds': 300,
        })
        assert response.status_code == 200
    assert AutoModePreferencesStore(root).read().question_timeout_enabled is False
    assert question_timeout_for(root, auto_mode=True) is None
    assert question_timeout_for(root, auto_mode=False, goal_running=True) is None


@pytest.mark.parametrize('seconds', [0, -1, 86401, True, '120', 1.5])
def test_auto_question_preferences_reject_invalid_duration(runtime_settings, seconds):
    with TestClient(create_runtime_app(runtime_settings)) as client:
        response = client.put('/api/preferences/auto-mode', json={
            'question_timeout_enabled': True, 'question_timeout_seconds': seconds,
        })
        assert response.status_code == 422


def test_invalid_preferences_leave_questions_waiting(tmp_path):
    (tmp_path / 'auto-mode-preferences.json').write_text('broken')
    assert question_timeout_for(tmp_path, auto_mode=True) is None


def test_a_running_goal_uses_the_question_timeout_without_auto_mode(tmp_path):
    """A goal's turns run unattended too. They get the timeout without being
    switched into Auto mode, and only when the setting is on."""

    store = AutoModePreferencesStore(tmp_path)
    # Off by default, so a goal round waits for the user until someone opts in.
    # What this MR changes is the *scope*: once it is on, a goal round gets the
    # timeout as well as an Auto-mode turn.
    assert question_timeout_for(tmp_path, auto_mode=False, goal_running=True) is None

    store.write(AutoModePreferences(question_timeout_enabled=True, question_timeout_seconds=120))
    assert question_timeout_for(tmp_path, auto_mode=False, goal_running=True) == 120
    assert question_timeout_for(tmp_path, auto_mode=True, goal_running=True) == 120
    # Neither kind of unattended turn: the question waits for the user.
    assert question_timeout_for(tmp_path, auto_mode=False, goal_running=False) is None

    # Switching it off silences both paths, the goal included.
    store.write(AutoModePreferences(question_timeout_enabled=False))
    assert question_timeout_for(tmp_path, auto_mode=False, goal_running=True) is None
    assert question_timeout_for(tmp_path, auto_mode=True, goal_running=False) is None
