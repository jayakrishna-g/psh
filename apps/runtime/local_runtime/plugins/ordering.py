"""Decide which plugins can load, and in what order."""

from __future__ import annotations

from collections.abc import Collection, Sequence
from typing import Protocol


class HasServices(Protocol):
    @property
    def name(self) -> str: ...
    @property
    def provides(self) -> tuple[str, ...]: ...
    @property
    def requires(self) -> tuple[str, ...]: ...


def load_order[P: HasServices](
    plugins: Sequence[P], available: Collection[str] = ()
) -> tuple[list[P], dict[str, str]]:
    """Return plugins with providers before their users, and why others can't load.

    Ties go by name, so the order never depends on how packages were found.
    ``available`` are the services the runtime itself provides.
    """
    problems: dict[str, str] = {}
    providers: dict[str, P] = {}
    waiting: list[P] = []
    for plugin in sorted(plugins, key=lambda p: p.name):
        if own := next((s for s in plugin.provides if s in available), None):
            problems[plugin.name] = f"the service {own!r} is the runtime's own"
            continue
        taken = next((s for s in plugin.provides if s in providers), None)
        if taken is not None:
            problems[plugin.name] = (
                f"the service {taken!r} is already provided by {providers[taken].name}; disable one of them"
            )
            continue
        providers.update(dict.fromkeys(plugin.provides, plugin))
        waiting.append(plugin)

    ordered: list[P] = []
    ready: set[str] = set(available)
    while waiting:
        # One at a time, so a plugin is placed as early as its name allows.
        plugin = next((p for p in waiting if ready.issuperset(p.requires)), None)
        if plugin is None:
            break
        waiting.remove(plugin)
        ordered.append(plugin)
        ready.update(plugin.provides)
    for plugin in waiting:
        missing = [s for s in plugin.requires if s not in providers and s not in available]
        if missing:
            problems[plugin.name] = f"no plugin provides {', '.join(map(repr, missing))}"
        else:
            blocked = ", ".join(repr(s) for s in plugin.requires if s not in ready)
            problems[plugin.name] = f"{blocked} cannot load first (it is blocked, or requires this plugin)"
    return ordered, problems
