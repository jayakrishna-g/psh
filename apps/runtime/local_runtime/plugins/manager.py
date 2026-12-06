"""Find, start and stop plugins, and build their capabilities for each agent."""

from __future__ import annotations

import asyncio
import importlib
import re
from collections.abc import Callable, Collection, Mapping, Sequence
from contextlib import AsyncExitStack
from dataclasses import dataclass, field
from importlib.metadata import EntryPoint, entry_points
from pathlib import Path
from threading import Lock
from typing import TYPE_CHECKING, Any

import structlog
from fastapi import FastAPI
from fastapi.params import Depends as DependsParam
from pydantic_ai.capabilities import CAPABILITY_TYPES, AbstractCapability

from local_runtime.plugins.api import AgentInfo, PluginContext
from local_runtime.plugins.builtin import builtin_plugins
from local_runtime.plugins.capability import PluginCapability, ToolNames
from local_runtime.plugins.config import (
    CONFIG_FILE,
    CapabilityEntry,
    PluginConfig,
    PluginConfigError,
    describe_error,
    load_plugin_config,
)
from local_runtime.plugins.ordering import load_order

if TYPE_CHECKING:
    from local_runtime.harness.auto_review.reviewer import AutoReviewer

logger = structlog.get_logger(__name__)

ENTRY_POINT_GROUP = "cairnly.plugins"
_NAME = re.compile(r"[a-z0-9][a-z0-9_-]*")
_START_TIMEOUT_SECONDS = 30.0
_STOP_TIMEOUT_SECONDS = 10.0
# What importing or running someone else's code can raise without it meaning
# the runtime itself is being stopped.
_PLUGIN_ERRORS = (Exception, SystemExit)

CapabilityType = type[AbstractCapability[Any]]


@dataclass(frozen=True)
class _Plugin:
    """A plugin, built in or installed, with its declarations read once and checked."""

    name: str
    distribution: str | None
    target: Any
    provides: tuple[str, ...] = ()
    requires: tuple[str, ...] = ()
    builtin: bool = False

    def call(self, method: str, *args: Any) -> Any:
        """Call an optional method; a plugin need not derive from CairnlyPlugin."""
        function = getattr(self.target, method, None)
        return function(*args) if function is not None else None


@dataclass(frozen=True)
class PluginSnapshot:
    """The plugins one agent is built with. Equal when the agent would be."""

    key: tuple[str, ...]
    _manager: PluginManager = field(compare=False, repr=False)
    _configured: tuple[tuple[CapabilityEntry, CapabilityType], ...] = field(default=(), compare=False, repr=False)

    def builtin_capabilities(
        self, agent: AgentInfo, *, only: Collection[str] | None = None, skip: Collection[str] = ()
    ) -> list[AbstractCapability[Any]]:
        """The built-in plugins' (those in ``only``, less those in ``skip``). Not wrapped: they are the runtime's own code."""
        built: list[AbstractCapability[Any]] = []
        # Started in dependency order; built in the order builtin_plugins lists them.
        listed = {plugin.name: index for index, plugin in enumerate(self._manager.installed)}
        running = sorted(self._manager.running, key=lambda entry: listed.get(entry[0].name, len(listed)))
        for plugin, ctx in running:
            if not plugin.builtin or (only is not None and plugin.name not in only) or plugin.name in skip:
                continue
            try:
                built.extend(plugin.call("capabilities", ctx.for_agent(agent)) or ())
            except Exception as exc:
                self._manager.report(plugin.name, f"could not build its capabilities: {describe_error(exc)}")
        return built

    def capabilities(
        self, agent: AgentInfo, *, reviewer: AutoReviewer | None, names: ToolNames
    ) -> list[AbstractCapability[Any]]:
        """The installed plugins' and the configured capabilities."""
        manager = self._manager
        built: list[AbstractCapability[Any]] = []

        def add(source: str, make: Callable[[], Sequence[AbstractCapability[Any]]]) -> None:
            manager.problems.pop(source, None)  # judged afresh for this agent
            try:
                made = list(make())
                for capability in made:
                    if not isinstance(capability, AbstractCapability):
                        raise TypeError(f"{type(capability).__name__} is not a pydantic-ai capability")
                wrapped = [
                    PluginCapability(capability, plugin=source, names=names, reviewer=reviewer, report=manager.report)
                    for capability in made
                ]
                for capability in wrapped:
                    capability.get_toolset()  # a broken one must fail here, not in the agent
            except _PLUGIN_ERRORS as exc:
                manager.report(source, f"could not build its capabilities: {describe_error(exc)}")
            else:
                built.extend(wrapped)

        for plugin, ctx in manager.running:
            if plugin.builtin:
                continue
            agent_ctx = ctx.for_agent(agent)
            add(plugin.name, lambda p=plugin, c=agent_ctx: p.call("capabilities", c) or ())
        for entry, cls in self._configured:
            add(entry.spec, lambda e=entry, c=cls: [c.from_spec(**e.options)])
        return built


class PluginManager:
    """The runtime's plugins.

    Built-in plugins and installed packages are found once, at ``start``:
    installing, removing or disabling one takes a restart. Capabilities named in config.toml are re-read
    when the file changes and apply from a chat's next turn.

    Nothing a plugin does may stop the runtime or a chat, so every failure is
    kept in ``problems`` and the plugin is left out.
    """

    def __init__(
        self,
        data_dir: Path,
        *,
        discover: Callable[[], Sequence[EntryPoint]] | None = None,
        builtins: Callable[[], Sequence[Any]] = builtin_plugins,
    ) -> None:
        self._data_dir = data_dir
        self._discover = discover or (lambda: list(entry_points(group=ENTRY_POINT_GROUP)))
        self._builtins = builtins
        self._lock = Lock()
        self.installed: list[_Plugin] = []
        self.disabled: list[str] = []
        self.running: list[tuple[_Plugin, PluginContext]] = []
        self.problems: dict[str, str] = {}
        self._types: dict[str, CapabilityType] = dict(CAPABILITY_TYPES)
        self._config_stamp: object = None
        self._config_problem: str | None = None
        self._config = PluginConfig()
        self._snapshot = PluginSnapshot((), self)

    def report(self, plugin: str, problem: str) -> None:
        if self.problems.get(plugin) != problem:
            self.problems[plugin] = problem
            logger.warning("Plugin problem", plugin=plugin, problem=problem)

    # ── Lifetime ────────────────────────────────────────────────────────────

    async def start(
        self,
        resources: AsyncExitStack,
        app: FastAPI | None = None,
        *,
        dependencies: Sequence[DependsParam] = (),
        services: Mapping[str, Any] | None = None,
    ) -> None:
        """Start the plugins; ``resources`` stops them in reverse order.

        ``services`` are the runtime's own, which any plugin can require.
        """
        self.installed, self.disabled, self.running, self.problems = [], [], [], {}
        self._types = dict(CAPABILITY_TYPES)
        self._config_stamp = None
        available = dict(services or {})
        resources.callback(self._reset)
        config = await asyncio.to_thread(self._read_config)
        if self._config_problem is not None:
            # With config.toml unreadable there is no telling which plugins the
            # user disabled, so no one else's code is started.
            logger.warning("Installed plugins not started", problem=self._config_problem)
            config = PluginConfig()
        installed = self._config_problem is None
        found = await asyncio.to_thread(self._find, config, installed)
        ordered, problems = load_order(found, available)
        for name, problem in problems.items():
            self.report(name, problem)
        for plugin in ordered:
            await self._start_plugin(plugin, config, available, resources, app, dependencies)

    def _reset(self) -> None:
        self.running = []
        self._config_stamp = None

    def _find(self, config: PluginConfig, installed: bool) -> list[_Plugin]:
        found: dict[str, _Plugin] = {}
        for target in self._builtins():
            if target.name in config.disabled:
                self.disabled.append(target.name)
                continue
            found[target.name] = _Plugin(
                name=target.name,
                distribution=None,
                target=target,
                provides=_names(target, "provides"),
                requires=_names(target, "requires"),
                builtin=True,
            )
        points: list[EntryPoint] = []
        try:
            if installed:
                points = sorted(self._discover(), key=lambda p: (p.name, p.value))
        except Exception as exc:
            self.report(ENTRY_POINT_GROUP, f"could not be listed: {describe_error(exc)}")
        for point in points:
            name = point.name
            if name in config.disabled:
                if name not in self.disabled:
                    self.disabled.append(name)
                # and never import it
                continue
            try:
                if not _NAME.fullmatch(name):
                    raise ValueError("a plugin name is lowercase letters, digits, '-' and '_'")
                if name in found:
                    raise ValueError("another plugin already has this name")
                target = point.load()
                if isinstance(target, type):
                    target = target()
                if (own := getattr(target, "name", "")) not in ("", name):
                    raise ValueError(f"the plugin calls itself {own!r}")
                found[name] = _Plugin(
                    name=name,
                    distribution=point.dist.name if point.dist is not None else None,
                    target=target,
                    provides=_names(target, "provides"),
                    requires=_names(target, "requires"),
                )
            except _PLUGIN_ERRORS as exc:
                self.report(name, f"could not be loaded: {describe_error(exc)}")
        self.installed = list(found.values())
        return self.installed

    async def _start_plugin(
        self,
        plugin: _Plugin,
        config: PluginConfig,
        services: dict[str, Any],
        resources: AsyncExitStack,
        app: FastAPI | None,
        dependencies: Sequence[DependsParam],
    ) -> None:
        missing = [service for service in plugin.requires if service not in services]
        if missing:
            self.report(plugin.name, f"needs {', '.join(map(repr, missing))}, whose plugin did not start")
            return
        disposers: AsyncExitStack | None = None
        routes_before = list(app.router.routes) if app is not None else []
        try:
            model = plugin.call("settings_model")
            settings = model.model_validate(config.settings.get(plugin.name, {})) if model else None
            types = {t.get_serialization_name(): _capability_type(t) for t in plugin.call("capability_types") or ()}
            context = PluginContext(
                name=plugin.name,
                data_dir=self._data_dir,
                settings=settings,
                _requires=frozenset(plugin.requires),
                _provides=frozenset(plugin.provides),
                _services={name: services[name] for name in plugin.requires},
            )
            async with asyncio.timeout(_START_TIMEOUT_SECONDS):
                starting = plugin.call("start", context)
                disposers = await starting if starting is not None else None
            unmet = [service for service in plugin.provides if service not in context._services]
            if unmet:
                raise LookupError(f"it did not provide {', '.join(map(repr, unmet))}")
            router = plugin.call("routes", context)
            if router is not None and app is not None:
                # A built-in keeps the paths its clients already use.
                prefix = "" if plugin.builtin else f"/api/plugins/{plugin.name}"
                app.include_router(router, prefix=prefix, dependencies=dependencies)
                app.openapi_schema = None
        except _PLUGIN_ERRORS as exc:
            if app is not None:
                _restore_routes(app, routes_before)
            await self._dispose(plugin.name, disposers)
            self.report(plugin.name, f"could not start: {describe_error(exc)}")
            return
        services.update({name: context._services[name] for name in plugin.provides})
        for name, cls in types.items():
            if name is None:
                continue
            if name in self._types:
                self.report(plugin.name, f"the capability name {name!r} is already taken")
            else:
                self._types[name] = cls
        self.running.append((plugin, context))
        added = [
            route
            for route in (app.router.routes if app is not None else ())
            if not any(route is before for before in routes_before)
        ]
        logger.info("Plugin started", plugin=plugin.name, distribution=plugin.distribution)

        async def stop() -> None:
            self.running = [entry for entry in self.running if entry[0] is not plugin]
            if app is not None:
                _restore_routes(app, [r for r in app.router.routes if not any(r is a for a in added)])
            await self._dispose(plugin.name, disposers)

        resources.push_async_callback(stop)

    async def _dispose(self, name: str, disposers: AsyncExitStack | None) -> None:
        if disposers is None:
            return
        try:
            async with asyncio.timeout(_STOP_TIMEOUT_SECONDS):
                await disposers.aclose()
        except _PLUGIN_ERRORS as exc:
            self.report(name, f"did not stop cleanly: {describe_error(exc)}")

    # ── Configured capabilities ─────────────────────────────────────────────

    def snapshot(self) -> PluginSnapshot:
        """The plugins as configured now. Reads a file, so call it off the event loop."""
        with self._lock:
            try:
                config = self._read_config_locked()
                key = (
                    *(f"plugin:{plugin.name}" for plugin, _ in self.running),
                    *(entry.key() for entry in config.capabilities),
                )
                if key != self._snapshot.key:
                    resolved = [(entry, self._resolve(entry)) for entry in config.capabilities]
                    self._snapshot = PluginSnapshot(
                        key, self, tuple((entry, cls) for entry, cls in resolved if cls is not None)
                    )
            except Exception as exc:
                self.report(CONFIG_FILE, f"could not be applied: {describe_error(exc)}")
            return self._snapshot

    def _read_config(self) -> PluginConfig:
        with self._lock:
            return self._read_config_locked()

    def _read_config_locked(self) -> PluginConfig:
        """The config, re-read if the file changed. A bad edit keeps the last good one."""
        try:
            stat = (self._data_dir / CONFIG_FILE).stat()
            stamp: object = (stat.st_mtime_ns, stat.st_size, stat.st_ino)
        except OSError:
            stamp = "missing"
        if stamp != self._config_stamp:
            self._config_stamp = stamp
            try:
                previous, self._config = self._config, load_plugin_config(self._data_dir)
                self._config_problem = None
                for entry in previous.capabilities:
                    self.problems.pop(entry.spec, None)  # the new entry is judged afresh
            except PluginConfigError as exc:
                self._config_problem = str(exc)
                logger.warning("Plugin config not applied", problem=str(exc))
        return self._config

    def _resolve(self, entry: CapabilityEntry) -> CapabilityType | None:
        try:
            module, separator, attribute = entry.spec.partition(":")
            if separator:
                target: Any = importlib.import_module(module)
                for part in attribute.split("."):
                    target = getattr(target, part)
                return _capability_type(target)
            if entry.spec not in self._types:
                raise LookupError("no capability has this name; use 'module:Class' for an installed package's")
            return self._types[entry.spec]
        except _PLUGIN_ERRORS as exc:
            self.report(entry.spec, f"could not be loaded: {describe_error(exc)}")
            return None

    # ── Status ──────────────────────────────────────────────────────────────

    def status(self) -> Mapping[str, Any]:
        self.snapshot()
        running = {plugin.name for plugin, _ in self.running}
        return {
            "plugins": [
                {
                    "name": plugin.name,
                    "distribution": plugin.distribution,
                    "builtin": plugin.builtin,
                    "provides": list(plugin.provides),
                    "requires": list(plugin.requires),
                    "running": plugin.name in running,
                }
                for plugin in self.installed
            ],
            "disabled": list(self.disabled),
            "capabilities": [entry.spec for entry in self._config.capabilities],
            "problems": {
                **self.problems,
                **({CONFIG_FILE: self._config_problem} if self._config_problem else {}),
            },
        }


def _restore_routes(app: FastAPI, routes: list[Any]) -> None:
    app.router.routes[:] = routes
    app.openapi_schema = None


def _names(target: Any, attribute: str) -> tuple[str, ...]:
    value = getattr(target, attribute, ())
    if isinstance(value, str) or not all(isinstance(name, str) for name in value):
        raise TypeError(f"{attribute} must be a tuple of service names")
    return tuple(value)


def _capability_type(target: Any) -> CapabilityType:
    if not (isinstance(target, type) and issubclass(target, AbstractCapability)):
        raise TypeError("it is not a pydantic-ai capability class")
    return target
