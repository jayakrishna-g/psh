from __future__ import annotations

from dev_utils.generate_runtime_docs import GENERATED_DOCS_ROOT, render_generated_docs


def test_generated_runtime_docs_are_current() -> None:
    expected_paths = {
        "actions/chatlifecycle-controller-invocations.md",
        "events/chatlifecycle-listeners.md",
        "state/chatlifecycle.dot",
        "state/chatlifecycle.md",
    }
    assert {str(path) for path in render_generated_docs()} == expected_paths

    mismatched: list[str] = []
    for relative_path, expected in render_generated_docs().items():
        path = GENERATED_DOCS_ROOT / relative_path
        if not path.exists():
            mismatched.append(f"missing {relative_path}")
            continue
        actual = path.read_text(encoding="utf-8")
        if actual != expected:
            mismatched.append(str(relative_path))

    assert mismatched == []
