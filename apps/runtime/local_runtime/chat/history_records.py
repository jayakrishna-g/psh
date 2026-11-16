"""Project committed chat history into reloadable HTTP message records."""

from __future__ import annotations

from typing import Any

from local_runtime.schemas.chat import ChatMessageRecord


def _records_from_lines(
    lines: list[dict[str, Any]],
    *,
    chat_id: str,
    pending_plan_slug: str | None = None,
) -> list[ChatMessageRecord]:
    """Collapse JSONL lines into one ``ChatMessageRecord`` per turn.

    Conversion lives in :mod:`local_runtime.persistence.chat.history_codec` so live and
    replay paths produce the same shape.

    ``pending_plan_slug`` (when supplied) is the slug of the plan
    currently awaiting user review — read from ``meta.pending_plan_slug``.
    We stamp ``is_active`` on each ``plan_saved`` record's metadata so
    the renderer's bottom-sheet pill is correct after chat reload (the
    journal itself never stored that flag).

    ``plan_saved`` records are also **deduplicated by slug** — every
    ``edit_plan`` call appends a new journal line for the same slug,
    and we want the hydrated shape to match the live ``addPlanState``
    upsert behaviour: one hidden state record per distinct slug, holding
    the latest content. We keep the LAST occurrence per slug and drop
    earlier same-slug records.
    """
    from local_runtime.persistence.chat.history_codec import load_for_ui

    raw = load_for_ui(lines, chat_id=chat_id)

    # Stamp is_active on every plan_saved record. Empty pending slug →
    # everything is inactive.
    for r in raw:
        if r.get("role") != "plan":
            continue
        md = r.get("metadata") or {}
        if md.get("kind") != "plan_saved":
            continue
        md["is_active"] = pending_plan_slug is not None and md.get("slug") == pending_plan_slug
        r["metadata"] = md

    # Same-slug dedup: keep only the last plan_saved record per slug.
    # The agent's iterative `edit_plan` flow appends one new journal
    # line per revision; live `addPlanState` upserts by slug, so hydrate
    # must produce the same shape.
    last_idx_by_slug: dict[str, int] = {}
    for idx, r in enumerate(raw):
        if r.get("role") != "plan":
            continue
        md = r.get("metadata") or {}
        if md.get("kind") != "plan_saved":
            continue
        slug = md.get("slug")
        if isinstance(slug, str) and slug:
            last_idx_by_slug[slug] = idx

    kept: list[dict[str, Any]] = []
    for idx, r in enumerate(raw):
        if r.get("role") == "plan":
            md = r.get("metadata") or {}
            if md.get("kind") == "plan_saved":
                slug = md.get("slug")
                if isinstance(slug, str) and slug:
                    if last_idx_by_slug.get(slug) != idx:
                        # An earlier revision of this slug — drop in
                        # favour of the latest one further down.
                        continue
        kept.append(r)

    return [ChatMessageRecord.model_validate(r) for r in kept]
