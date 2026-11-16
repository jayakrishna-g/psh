"""Optional provider SDKs stay out of the runtime's startup import."""

from __future__ import annotations

import subprocess
import sys


def test_runtime_app_import_defers_anthropic_and_google_sdks() -> None:
    # The Anthropic and Google SDKs are hundreds of modules; only a
    # user-configured Anthropic or Gemini provider needs them, so a runtime
    # start must not pay for them (the LLM clients import them on first use).
    result = subprocess.run(
        [
            sys.executable,
            "-W",
            "ignore",
            "-c",
            (
                "import sys; import local_runtime.main; "
                "loaded = [m for m in ('anthropic', 'pydantic_ai.models.anthropic', "
                "'pydantic_ai.models.google', 'google.genai') if m in sys.modules]; "
                "assert not loaded, loaded"
            ),
        ],
        check=False,
        capture_output=True,
        text=True,
    )

    assert result.returncode == 0, result.stderr
