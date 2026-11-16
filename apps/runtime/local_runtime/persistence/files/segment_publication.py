"""Keep uncommitted compaction candidates out of filesystem recovery."""

from pathlib import Path

from local_runtime.persistence.files.atomic import sync_directory
from local_runtime.persistence.files.jsonl import replace_jsonl_dicts


def pending_segment_path(segment: Path) -> Path:
    return segment.with_name(f".{segment.name}.pending")


def prepare_segment(segment: Path) -> None:
    # Persist this before writing the candidate, including on retries.
    replace_jsonl_dicts(pending_segment_path(segment), [{"version": 1}])


def publish_segment(segment: Path) -> None:
    """Publish only after SQL commit, or after finding this segment in SQL.

    A crash after SQL commit can leave the marker. The next indexed write must
    finish publication before adding new turns. Until then, a rebuild can use
    the untouched predecessor without losing any post-compaction messages.
    """
    try:
        pending_segment_path(segment).unlink()
    except FileNotFoundError:
        return
    sync_directory(segment.parent)
