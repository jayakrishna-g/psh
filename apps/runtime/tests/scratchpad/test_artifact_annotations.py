"""Comments on artifacts: annotations that name an artifact by id.

Artifact files live in the runtime data dir, outside every workspace, so a
workspace-relative file annotation cannot point at them. The runtime resolves
the artifact's file and names its path for the agent.
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest
from local_runtime.persistence.artifact.artifact_store import ArtifactStore
from local_runtime.scratchpad.contracts import ScratchpadError
from local_runtime.scratchpad.file_layout import scratchpad_draft_item_path
from local_runtime.scratchpad.schema import AnnotationDescriptor, ArtifactAnnotationTarget
from local_runtime.scratchpad.service import ScratchpadService
from pydantic import ValidationError


class _WorkspaceStore:
    async def get_required(self, workspace_id: str):
        if workspace_id != "ws_test123":
            raise LookupError(workspace_id)
        return SimpleNamespace(id=workspace_id)


def _service(data_root: Path) -> ScratchpadService:
    async def current_user() -> str:
        return "user-1"

    return ScratchpadService(
        data_root, workspace_store=_WorkspaceStore(), current_user_resolver=current_user
    )


@pytest.mark.asyncio
async def test_an_artifact_comment_names_the_file_for_the_agent(tmp_path: Path) -> None:
    data_root = tmp_path / "data"
    artifact = ArtifactStore(data_root).create(
        workspace_id="ws_test123",
        chat_id="chat_a",
        kind="slides",
        title="Q3 Review",
        content="export default [];\n",
    )
    service = _service(data_root)
    draft = await service.create_draft("ws_test123", draft_id="draft_artifact1")
    target = ArtifactAnnotationTarget(
        artifact_id=artifact.record.artifact_id,
        revision="sha256:abc",
        start_line=95,
        end_line=97,
    )

    item = await service.stage_annotation(
        "ws_test123",
        draft.draft_id,
        comment="Make this title shorter",
        target=target,
        quoted_text='Picked element: <h1> "Model A vs Model B" on slide 1',
    )

    assert item.display_name == "Comment on q3-review.slides.jsx"
    assert item.annotation is not None and item.annotation.target == target
    snapshot = scratchpad_draft_item_path(
        service.data_root, "ws_test123", draft.draft_id, item.ref_id
    ).read_text()
    assert "- Type: artifact file" in snapshot
    assert f"- Artifact ID: {artifact.record.artifact_id}" in snapshot
    assert f'- Path: "{artifact.path}"' in snapshot
    assert "- Lines: 95-97" in snapshot
    assert "Make this title shorter" in snapshot


@pytest.mark.asyncio
async def test_a_comment_on_a_deleted_artifact_is_refused(tmp_path: Path) -> None:
    service = _service(tmp_path / "data")
    draft = await service.create_draft("ws_test123", draft_id="draft_artifact2")

    with pytest.raises(ScratchpadError) as raised:
        await service.stage_annotation(
            "ws_test123",
            draft.draft_id,
            comment="x",
            target=ArtifactAnnotationTarget(artifact_id="art_0123456789", revision="r"),
            quoted_text="q",
        )

    assert raised.value.code == "scratchpad_invalid_annotation"


def test_artifact_targets_validate_like_file_targets() -> None:
    parsed = AnnotationDescriptor.model_validate(
        {
            "comment": "c",
            "target": {"kind": "artifact", "artifact_id": "art_0123456789", "revision": "r"},
            "quote_sha256": "0" * 64,
            "quote_preview": "q",
        }
    )
    assert isinstance(parsed.target, ArtifactAnnotationTarget)

    for bad in (
        {"artifact_id": "../etc/passwd", "revision": "r"},
        {"artifact_id": "art_0123456789", "revision": " "},
        {"artifact_id": "art_0123456789", "revision": "r", "start_line": 3},
        {"artifact_id": "art_0123456789", "revision": "r", "start_line": 5, "end_line": 4},
        {"artifact_id": "art_0123456789", "revision": "r", "path": "/abs"},
    ):
        with pytest.raises(ValidationError):
            ArtifactAnnotationTarget(**bad)
