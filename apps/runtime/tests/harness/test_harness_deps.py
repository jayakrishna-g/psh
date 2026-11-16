"""HarnessDeps — protocol compliance + sub-agent cloning."""

from __future__ import annotations

from pathlib import Path

from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.factory import build_backend
from local_runtime.schemas.customization import CustomizationSettings
from local_runtime.scratchpad.schema import ScratchpadRunScope
from subagents_pydantic_ai import SubAgentDepsProtocol


def test_harness_deps_satisfies_subagent_protocol(tmp_path: Path) -> None:
    """``SubAgentCapability`` checks this protocol at runtime."""
    deps = HarnessDeps(backend=build_backend(tmp_path))
    assert isinstance(deps, SubAgentDepsProtocol)
    assert deps.subagents == {}


def test_clone_with_zero_depth_gives_child_empty_subagents_dict(tmp_path: Path) -> None:
    """A clone at ``max_depth=0`` blocks grandchildren by handing the child an
    empty ``subagents`` dict — the child can't re-enter the task tool."""
    parent = HarnessDeps(backend=build_backend(tmp_path))
    parent.subagents["general-purpose"] = object()  # parent has registered a subagent

    child = parent.clone_for_subagent(max_depth=0)
    assert child.subagents == {}
    assert child.backend is parent.backend  # shared


def test_clone_with_positive_depth_shares_subagents_dict(tmp_path: Path) -> None:
    parent = HarnessDeps(backend=build_backend(tmp_path))
    parent.subagents["general-purpose"] = object()

    child = parent.clone_for_subagent(max_depth=1)
    assert child.subagents is parent.subagents
    assert child.backend is parent.backend


def test_clone_preserves_manifest_authorized_scratchpad_scope(tmp_path: Path) -> None:
    scope = ScratchpadRunScope(
        workspace_id="workspace",
        chat_id="chat",
        root=tmp_path / "scratchpad",
        work_dir=tmp_path / "scratchpad" / "work",
        references=[],
    )
    parent = HarnessDeps(backend=build_backend(tmp_path), scratchpad=scope)

    child = parent.clone_for_subagent()

    assert child.scratchpad is scope


def test_clone_preserves_run_personalization(tmp_path: Path) -> None:
    personalization = CustomizationSettings(
        tone="friendly",
        custom_instructions="Explain uncommon acronyms.",
    )
    parent = HarnessDeps(
        backend=build_backend(tmp_path),
        personalization=personalization,
    )

    child = parent.clone_for_subagent()

    assert child.personalization is personalization


def test_clone_preserves_user_identity_fields(tmp_path: Path) -> None:
    parent = HarnessDeps(
        backend=build_backend(tmp_path),
        user_id="user-1",
        user_email="dev@example.com",
        chat_id="chat-1",
        message_id="msg-1",
    )
    child = parent.clone_for_subagent(max_depth=0)
    assert child.user_id == "user-1"
    assert child.user_email == "dev@example.com"
    assert child.chat_id == "chat-1"
    assert child.message_id == "msg-1"
