from __future__ import annotations

from local_runtime.chat.runtime_builder import _sdk_instructions_from_metadata
from local_runtime.prompts.system_prompt import compose_system_prompt
from local_runtime.settings import RuntimeSettings


def test_runtime_settings_defaults_to_interactive(tmp_path):
    settings = RuntimeSettings(default_cwd=tmp_path, db_path=tmp_path / "cairnly.db")

    assert settings.non_interactive is False


def test_sdk_instructions_are_appended_only_when_metadata_present():
    assert _sdk_instructions_from_metadata({}) is None

    section = _sdk_instructions_from_metadata(
        {"cairnly_runtime": {"instructions": "Finish without questions."}}
    )

    assert section == "Cairnly SDK instructions.\n\nFinish without questions."


def test_compose_system_prompt_accepts_extra_sections():
    prompt = compose_system_prompt(
        identity="identity",
        mode_prompt=None,
        environment="environment",
        active_plan=None,
        agents_md=None,
        extra_sections=["sdk extra"],
    )

    assert "sdk extra" in prompt
    assert prompt.endswith("sdk extra")
