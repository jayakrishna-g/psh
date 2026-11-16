"""Generate checked-in runtime documentation from source metadata."""

from __future__ import annotations

import ast
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path

from dev_utils.state_machine_docs import (
    render_chatlifecycle_state_machine_dot,
    render_chatlifecycle_state_machine_markdown,
)
from local_runtime.chatlifecycle.controller import (
    ChatLifecycleController,
)
from local_runtime.chatlifecycle.events_router import chatlifecycle_events
from local_runtime.chatlifecycle.schema import (
    CHATLIFECYCLE_DOMAIN,
    ChatLifecycleSnapshot,
    ChatLifecycleTransition,
)
from local_runtime.event_bus.app import RuntimeEventApp

RUNTIME_ROOT = Path(__file__).resolve().parents[1]
SOURCE_ROOT = RUNTIME_ROOT / "local_runtime"
GENERATED_DOCS_ROOT = RUNTIME_ROOT / "generated_docs"
CONTROLLER_PATH = (
    SOURCE_ROOT / "chatlifecycle" / "controller.py"
)


@dataclass(frozen=True)
class ControllerAction:
    name: str
    line: int
    doc: str
    events: tuple[str, ...]
    composed_actions: tuple[str, ...]


@dataclass(frozen=True)
class ControllerInvocation:
    path: str
    line: int
    context: str
    call: str


def render_generated_docs() -> dict[Path, str]:
    """Return generated docs keyed by paths relative to ``generated_docs``."""

    return {
        Path("state/chatlifecycle.dot"): render_chatlifecycle_state_machine_dot(),
        Path("state/chatlifecycle.md"): render_chatlifecycle_state_machine_markdown(),
        Path("events/chatlifecycle-listeners.md"): render_chatlifecycle_event_listeners_markdown(),
        Path("actions/chatlifecycle-controller-invocations.md"): (
            render_chatlifecycle_controller_invocations_markdown()
        ),
    }


def write_generated_docs() -> None:
    for relative_path, content in render_generated_docs().items():
        path = GENERATED_DOCS_ROOT / relative_path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
    _write_graphviz_svg(
        dot_relative_path=Path("state/chatlifecycle.dot"),
        svg_relative_path=Path("state/chatlifecycle.svg"),
    )


def _write_graphviz_svg(
    *,
    dot_relative_path: Path,
    svg_relative_path: Path,
) -> None:
    svg_path = GENERATED_DOCS_ROOT / svg_relative_path
    if shutil.which("dot") is None:
        if svg_path.exists():
            svg_path.unlink()
        return

    dot_path = GENERATED_DOCS_ROOT / dot_relative_path
    svg_path.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["dot", "-Tsvg", str(dot_path), "-o", str(svg_path)],
        check=True,
    )


def render_chatlifecycle_event_listeners_markdown() -> str:
    app = RuntimeEventApp()
    app.include_router(chatlifecycle_events)
    bus = app.bus
    listeners = [
        listener
        for listener in bus.listeners()
        if listener.module.startswith("local_runtime.")
    ]
    lines: list[str] = [
        "# ChatLifecycle Event Listeners",
        "",
        "This document is generated from the ChatLifecycle event bus wiring.",
        "",
        "## Bus",
        "",
        f"- Domain: `{CHATLIFECYCLE_DOMAIN}`",
        f"- Bus: `{bus.__class__.__module__}.{bus.__class__.__name__}`",
        f"- Event payload: `{ChatLifecycleTransition.__module__}.{ChatLifecycleTransition.__name__}`",
        f"- Snapshot payload: `{ChatLifecycleSnapshot.__module__}.{ChatLifecycleSnapshot.__name__}`",
        "",
        "## Registered Listeners",
        "",
        "| Domain | Scope | Listener | Kind |",
        "|---|---|---|---|",
    ]
    if listeners:
        for listener in listeners:
            lines.append(
                f"| `{listener.domain or '*'}` | `{listener.scope or '*'}` | "
                f"`{listener.qualified_name}` | `{listener.kind}` |"
            )
    else:
        lines.append("| `*` | `*` | _None_ | `n/a` |")
    lines.append("")
    return "\n".join(lines)


def render_chatlifecycle_controller_invocations_markdown() -> str:
    actions = _controller_actions()
    invocations = _controller_invocations({action.name for action in actions})
    lines: list[str] = [
        "# ChatLifecycle Controller Actions",
        "",
        "This document is generated from `ChatLifecycleController` and runtime call sites.",
        "",
        "## Controller Actions",
        "",
        "| Action | Event(s) | Composes | Description |",
        "|---|---|---|---|",
    ]
    for action in actions:
        events = ", ".join(f"`{event}`" for event in action.events) or "-"
        composed = (
            ", ".join(f"`{name}`" for name in action.composed_actions)
            or "-"
        )
        lines.append(
            f"| `{action.name}` | {events} | {composed} | {action.doc or '-'} |"
        )

    lines.extend(
        [
            "",
            "## Invocation Sites",
            "",
            # No line numbers: they would make the doc (and its currency
            # test) stale on every unrelated edit above a call site.
            "| File | Context | Call |",
            "|---|---|---|",
        ]
    )
    for invocation in invocations:
        lines.append(
            f"| `{invocation.path}` | `{invocation.context}` | `{invocation.call}` |"
        )
    if not invocations:
        lines.append("| _None_ | - | - |")
    lines.append("")
    return "\n".join(lines)


def _controller_actions() -> tuple[ControllerAction, ...]:
    source = CONTROLLER_PATH.read_text(encoding="utf-8")
    tree = ast.parse(source)
    class_node = next(
        node
        for node in ast.walk(tree)
        if isinstance(node, ast.ClassDef) and node.name == ChatLifecycleController.__name__
    )
    actions: list[ControllerAction] = []
    for node in class_node.body:
        if not isinstance(node, ast.AsyncFunctionDef):
            continue
        if node.name.startswith("_"):
            continue
        events = sorted(
            {
                event.attr
                for event in ast.walk(node)
                if isinstance(event, ast.Attribute)
                and isinstance(event.value, ast.Name)
                and event.value.id == "ChatLifecycleEvent"
            }
        )
        composed_actions = sorted(
            {
                call.func.attr
                for call in ast.walk(node)
                if isinstance(call, ast.Call)
                and isinstance(call.func, ast.Attribute)
                and isinstance(call.func.value, ast.Name)
                and call.func.value.id == "self"
                and not call.func.attr.startswith("_")
                and call.func.attr != node.name
            }
        )
        actions.append(
            ControllerAction(
                name=node.name,
                line=node.lineno,
                doc=ast.get_docstring(node) or "",
                events=tuple(events),
                composed_actions=tuple(composed_actions),
            )
        )
    return tuple(actions)


def _controller_invocations(action_names: set[str]) -> tuple[ControllerInvocation, ...]:
    invocations: list[ControllerInvocation] = []
    for path in sorted(SOURCE_ROOT.rglob("*.py")):
        if path == CONTROLLER_PATH:
            continue
        source = path.read_text(encoding="utf-8")
        tree = ast.parse(source)
        parents: dict[ast.AST, ast.AST] = {}
        for parent in ast.walk(tree):
            for child in ast.iter_child_nodes(parent):
                parents[child] = parent
        lines = source.splitlines()
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and _is_controller_constructor(node):
                invocations.append(
                    ControllerInvocation(
                        path=str(path.relative_to(RUNTIME_ROOT)),
                        line=node.lineno,
                        context=_context_for(node, parents),
                        call=_call_source(node, lines),
                    )
                )
                continue
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and node.func.attr in action_names
            ):
                invocations.append(
                    ControllerInvocation(
                        path=str(path.relative_to(RUNTIME_ROOT)),
                        line=node.lineno,
                        context=_context_for(node, parents),
                        call=_call_source(node, lines),
                    )
                )
    return tuple(sorted(invocations, key=lambda item: (item.path, item.line, item.call)))


def _is_controller_constructor(node: ast.Call) -> bool:
    return isinstance(node.func, ast.Name) and node.func.id == ChatLifecycleController.__name__


def _context_for(node: ast.AST, parents: dict[ast.AST, ast.AST]) -> str:
    current = parents.get(node)
    while current is not None:
        if isinstance(current, ast.FunctionDef | ast.AsyncFunctionDef):
            return current.name
        current = parents.get(current)
    return "<module>"


def _call_source(node: ast.Call, lines: list[str]) -> str:
    if node.lineno == node.end_lineno:
        return lines[node.lineno - 1][node.col_offset : node.end_col_offset].strip()
    return lines[node.lineno - 1][node.col_offset:].strip()


def main() -> None:
    write_generated_docs()


if __name__ == "__main__":
    main()
