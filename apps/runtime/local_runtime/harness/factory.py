"""Harness factory facade."""

from __future__ import annotations

from collections.abc import Mapping
from pathlib import Path
from typing import TYPE_CHECKING, Any

from local_runtime.customization.context_compaction import DEFAULT_COMPACT_THRESHOLD
from local_runtime.harness.auto_review import AutoReviewLog
from local_runtime.harness.backend import SandboxedLocalBackend
from local_runtime.harness.capabilities.builder import (
    CapabilityBuildContext,
    HarnessCapabilityBuilder,
)
from local_runtime.harness.capabilities.image import ImageModelFactory
from local_runtime.harness.modes import HarnessMode, resolve_profile
from local_runtime.harness.permissions import PermissionEvaluator, load_permissions
from local_runtime.managed_projects import is_managed_project
from local_runtime.memory import MarkdownMemoryStore, ScopedMemoryRepository
from local_runtime.persistence.artifact.artifact_store import ArtifactStore
from local_runtime.persistence.chat.chat_metadata import ChatMetadataFileStore as ChatMetaStore
from local_runtime.persistence.chat.chat_plans import ChatPlanFileStore as PlanStore
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.plugins.manager import PluginSnapshot
from local_runtime.scratchpad.schema import LocalPathTarget, ScratchpadRunScope
from local_runtime.scratchpad.service import ScratchpadService
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.models import Model

if TYPE_CHECKING:
    from local_runtime.harness.auto_review.reviewer import ReviewModel


def resolve_mode(mode: str | None) -> HarnessMode:
    """Normalize a raw mode string; fall back to ``edit`` for unknown values."""
    return resolve_profile(mode).name


def _global_skill_roots() -> list[Path]:
    """Existing global skill directories (the workspace-local ones are already
    inside the sandbox)."""
    from local_runtime.settings import data_dir

    candidates = [
        Path.home() / ".agents" / "skills",
        data_dir() / "skills",
    ]
    return [p.resolve() for p in candidates if p is not None and p.is_dir()]


def build_backend(
    workspace_root: Path,
    *,
    enable_execute: bool = True,
    scratchpad: ScratchpadRunScope | None = None,
    artifact_root: Path | None = None,
) -> SandboxedLocalBackend:
    """Construct the workspace backend rooted at ``workspace_root``.

    Global skill directories are added as *read-only* roots: skills reference
    their resource files by path, so the agent can ``read``/``grep`` them
    directly, but ``write``/``edit`` there are refused. When a Chat
    Scratchpad is bound, the complete Chat ``agent/inputs`` directory is
    admitted read-only, while ``work`` is writable; manifests and immutable
    objects stay outside the tool sandbox. ``artifact_root`` (the user's
    artifact files in the runtime data dir) is writable too, so the agent edits
    artifacts with the same tools as project files.
    """
    resolved = workspace_root.expanduser().resolve()
    discovered_skill_roots = _global_skill_roots()
    skill_roots = [p for p in discovered_skill_roots if not p.is_relative_to(resolved)]
    scratchpad_roots: list[Path] = []
    scratchpad_input_roots: list[Path] = []
    scratchpad_read_only_roots: list[Path] = []
    scratchpad_protected_roots: list[Path] = []
    managed_project_roots: list[Path] = []
    if scratchpad is not None:
        work = scratchpad.work_dir.resolve()
        inputs = (scratchpad.root / "agent" / "inputs").resolve()
        scratchpad_roots.append(work)
        scratchpad_input_roots.append(inputs)
        protected_root = (scratchpad.runtime_data_root or scratchpad.root).resolve()
        scratchpad_protected_roots.append(protected_root)
        # A hand-off copy or MR checkout lives in the data dir but is this
        # Chat's project, not control-plane data.
        if is_managed_project(resolved, protected_root):
            managed_project_roots.append(resolved)
        # Normally global roots nested in a workspace are intentionally left
        # to ordinary workspace policy. A custom data dir is different: once
        # it becomes a protected control-plane subtree, its packaged skills
        # need an explicit read-only exception to remain usable.
        skill_roots.extend(
            skill_root
            for skill_root in discovered_skill_roots
            if skill_root not in skill_roots
            and any(
                skill_root.is_relative_to(protected_root)
                for protected_root in scratchpad_protected_roots
            )
        )
        scratchpad_read_only_roots.extend(
            reference.local_path
            for reference in scratchpad.references
            if reference.local_path is not None and isinstance(reference.target, LocalPathTarget)
        )
    artifact_roots: list[Path] = []
    if artifact_root is not None:
        artifact_root.mkdir(parents=True, exist_ok=True)
        artifact_roots.append(artifact_root.resolve())
    protected_skill_roots = [
        skill_root
        for skill_root in skill_roots
        if any(
            skill_root.is_relative_to(protected_root)
            for protected_root in scratchpad_protected_roots
        )
    ]
    return SandboxedLocalBackend(
        root_dir=str(resolved),
        allowed_directories=[
            str(resolved),
            *(str(p) for p in skill_roots),
            *(str(p) for p in scratchpad_input_roots),
            *(str(p) for p in scratchpad_roots),
            *(str(p) for p in artifact_roots),
        ],
        enable_execute=enable_execute,
        read_only_roots=[*skill_roots, *scratchpad_input_roots],
        scratchpad_read_only_roots=scratchpad_read_only_roots,
        protected_roots=scratchpad_protected_roots,
        protected_read_only_roots=[*protected_skill_roots, *scratchpad_input_roots],
        protected_writable_roots=[*scratchpad_roots, *managed_project_roots, *artifact_roots],
        execute_output_dir=(scratchpad.work_dir if scratchpad is not None else None),
        artifact_root=artifact_roots[0] if artifact_roots else None,
    )


def build_capabilities(
    mode: str | None,
    *,
    workspace_root: Path | None = None,
    subagent_model: str | Model | None = None,
    context_window: int | None = None,
    compact_threshold: float = DEFAULT_COMPACT_THRESHOLD,
    llm_id: str | None = None,
    supports_image_input: bool = False,
    image_model_factory: ImageModelFactory | None = None,
    supports_document_input: bool = False,
    memory_repository: ScopedMemoryRepository | None = None,
    memory_store: MarkdownMemoryStore | None = None,
    plan_store: PlanStore | None = None,
    artifact_store: ArtifactStore | None = None,
    meta_store: ChatMetaStore | None = None,
    message_store: MessageStore | None = None,
    workspace_id: str | None = None,
    chat_id: str | None = None,
    authenticated_cairnly_user: Mapping[str, Any] | None = None,
    user_timezone: str | None = None,
    disabled_runtime_default_mcp_server_ids: set[str] | None = None,
    runtime_default_mcp: list[tuple[str, Any, str | None]] | None = None,
    desktop_mcp: list[tuple[str, Any, str | None]] | None = None,
    enabled_runtime_default_mcp_server_ids: set[str] | None = None,
    user_id: str | None = None,
    chat: Any | None = None,
    scratchpad_service: ScratchpadService | None = None,
    auto_mode: bool = False,
    auto_review_model: str | Model | ReviewModel | None = None,
    auto_review_log: AutoReviewLog | None = None,
    incognito: bool = False,
    bot_interactions: Any | None = None,
    plugins: PluginSnapshot | None = None,
) -> tuple[list[AbstractCapability[Any]], PermissionEvaluator | None]:
    """Return ``(capabilities, permissions)`` for the requested mode."""
    result = (
        HarnessCapabilityBuilder(
            CapabilityBuildContext(
                mode=mode,
                workspace_root=workspace_root,
                subagent_model=subagent_model,
                context_window=context_window,
                compact_threshold=compact_threshold,
                llm_id=llm_id,
                supports_image_input=supports_image_input,
                image_model_factory=image_model_factory,
                supports_document_input=supports_document_input,
                memory_repository=memory_repository,
                memory_store=memory_store,
                plan_store=plan_store,
                artifact_store=artifact_store,
                meta_store=meta_store,
                message_store=message_store,
                workspace_id=workspace_id,
                chat_id=chat_id,
                authenticated_cairnly_user=authenticated_cairnly_user,
                user_timezone=user_timezone,
                disabled_runtime_default_mcp_server_ids=(disabled_runtime_default_mcp_server_ids),
                runtime_default_mcp=runtime_default_mcp,
                desktop_mcp=desktop_mcp,
                enabled_runtime_default_mcp_server_ids=(enabled_runtime_default_mcp_server_ids),
                user_id=user_id,
                chat=chat,
                scratchpad_service=scratchpad_service,
                auto_mode=auto_mode,
                auto_review_model=auto_review_model,
                auto_review_log=auto_review_log,
                incognito=incognito,
                bot_interactions=bot_interactions,
                plugins=plugins,
            ),
            permissions_loader=load_permissions,
        )
        .add_standard_stack()
        .build()
    )
    return result.capabilities, result.permissions


def build_permissions_for(workspace_root: Path | None) -> PermissionEvaluator:
    """Convenience wrapper around :func:`load_permissions`."""
    return load_permissions(workspace_root)
