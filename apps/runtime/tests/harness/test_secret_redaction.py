"""SecretRedaction is intentionally not wired into the capability stack.

The upstream shield blocks whole turns when generated output contains
secret-looking names such as ``aws_secret_key``. The runtime still sanitizes
persisted error messages, but it should not abort normal agent output.
"""

from __future__ import annotations

from local_runtime.harness.factory import build_capabilities


def test_secret_redaction_capability_is_absent_in_every_mode() -> None:
    for mode in ("edit", "plan", "dangerous-edit"):
        caps, _ = build_capabilities(mode)
        names = {type(c).__name__ for c in caps}
        assert "SecretRedaction" not in names, f"SecretRedaction still enabled in {mode}"


def test_secret_redaction_no_longer_blocks_aws_secret_key_mentions() -> None:
    caps, _ = build_capabilities("edit")
    names = {type(c).__name__ for c in caps}
    assert "SecretRedaction" not in names
