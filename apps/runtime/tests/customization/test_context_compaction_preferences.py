import pytest
from fastapi.testclient import TestClient
from local_runtime.customization.context_compaction import (
    ContextCompactionPreferences,
    ContextCompactionPreferencesStore,
    load_context_compaction_preferences,
)
from local_runtime.main import create_runtime_app

PATH = '/api/preferences/context-compaction'


def test_compaction_preferences_default_to_85_percent_and_persist(runtime_settings):
    root = runtime_settings.resolved_data_dir
    with TestClient(create_runtime_app(runtime_settings)) as client:
        assert client.get(PATH).json() == {'threshold_percent': 85, 'threshold_tokens': None}
        response = client.put(PATH, json={'threshold_percent': 70, 'threshold_tokens': 200_000})
        assert response.status_code == 200
        assert client.get(PATH).json() == {'threshold_percent': 70, 'threshold_tokens': 200_000}
    assert load_context_compaction_preferences(root) == ContextCompactionPreferences(
        threshold_percent=70, threshold_tokens=200_000,
    )


@pytest.mark.parametrize('body', [
    {'threshold_percent': 49},
    {'threshold_percent': 96},
    {'threshold_percent': True},
    {'threshold_percent': '85'},
    {'threshold_percent': 85.5},
    {'threshold_tokens': 31_999},
    {'threshold_tokens': 10_000_001},
    {'threshold_tokens': '200000'},
    {'threshold_percent': 85, 'surprise': 1},
])
def test_compaction_preferences_reject_out_of_range_values(runtime_settings, body):
    with TestClient(create_runtime_app(runtime_settings)) as client:
        assert client.put(PATH, json=body).status_code == 422
        assert client.get(PATH).json()['threshold_percent'] == 85


def test_unreadable_compaction_preferences_fall_back_to_the_defaults(runtime_settings):
    root = runtime_settings.resolved_data_dir
    root.mkdir(parents=True, exist_ok=True)
    (root / 'context-compaction-preferences.json').write_text('{"threshold_percent": 5}')
    assert load_context_compaction_preferences(root) == ContextCompactionPreferences()
    with TestClient(create_runtime_app(runtime_settings)) as client:
        assert client.get(PATH).status_code == 409


def test_a_symlinked_preferences_file_is_refused(tmp_path):
    target = tmp_path / 'elsewhere.json'
    target.write_text('{"threshold_percent": 60}')
    (tmp_path / 'context-compaction-preferences.json').symlink_to(target)
    store = ContextCompactionPreferencesStore(tmp_path)
    with pytest.raises(ValueError):
        store.read()
    with pytest.raises(ValueError):
        store.write(ContextCompactionPreferences(threshold_percent=70))
    assert target.read_text() == '{"threshold_percent": 60}'


@pytest.mark.parametrize(('preferences', 'window', 'threshold'), [
    # The percentage alone.
    (ContextCompactionPreferences(), 200_000, 0.85),
    (ContextCompactionPreferences(threshold_percent=60), 200_000, 0.6),
    # A token threshold that comes first wins: 200K of a 1M window.
    (ContextCompactionPreferences(threshold_tokens=200_000), 1_000_000, 0.2),
    # One the percentage reaches first does not.
    (ContextCompactionPreferences(threshold_tokens=200_000), 128_000, 0.85),
    # An unknown window leaves the percentage.
    (ContextCompactionPreferences(threshold_tokens=200_000), None, 0.85),
])
def test_compaction_starts_at_whichever_threshold_comes_first(preferences, window, threshold):
    assert preferences.compact_threshold(window) == pytest.approx(threshold)
