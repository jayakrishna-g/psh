"""A tiny FastAPI-flavoured dependency resolver for event handlers.

Reuses FastAPI's ``Depends`` *marker* and the ``dependency_overrides`` override
model, but is our **own** dispatcher — event routing keys on
``(domain, event type, scope)``, not HTTP method/path, so ``APIRouter`` /
Starlette routing / FastAPI's private ``solve_dependencies()`` are not reused.

Supported handler-parameter shapes — and **nothing else**:
  * the ``event`` (a ``RuntimeEvent`` subclass annotation)
  * ``EventContext``
  * ``Depends(provider)`` with an explicit zero-arg callable provider
  * ``Annotated[T, Depends(provider)]``

Unsupported shapes (generator/teardown deps, class-callables, ``Request``)
**fail loudly** rather than silently leaking. Teardown-needing resources are
modelled explicitly in ``EventContext``, not hidden in DI. Keep this module
small; if it grows past the supported shapes, simplify the surface instead of
replicating FastAPI semantics.
"""

from __future__ import annotations

import inspect
from collections.abc import Callable, Mapping
from typing import Annotated, Any, get_args, get_origin

from fastapi import Depends, Request
from fastapi.params import Depends as DependsMarker

from local_runtime.event_bus.context import EventContext
from local_runtime.schemas.events import RuntimeEvent

__all__ = [
    "Depends",
    "EventHandlerReturnError",
    "UnsupportedEventDependencyError",
    "resolve_and_call",
]

ContextFactory = Callable[[RuntimeEvent], EventContext]
Overrides = Mapping[Callable[..., Any], Callable[..., Any]]


class UnsupportedEventDependencyError(TypeError):
    """Raised when a handler declares a dependency shape we don't support."""


class EventHandlerReturnError(TypeError):
    """Raised when an event handler returns a non-``None`` value."""


def _resolve_annotation(annotation: Any, handler: Callable[..., Any]) -> Any:
    """Evaluate a (possibly stringized, PEP 563) annotation in the handler's
    module globals. Only called for non-``Depends``-default params, so a
    ``Depends`` param's annotation (which may reference a test-local type) is
    never evaluated."""

    if annotation is inspect.Parameter.empty:
        return annotation
    if isinstance(annotation, str):
        globalns = getattr(handler, "__globals__", {})
        try:
            return eval(annotation, globalns)  # same as typing.get_type_hints
        except Exception as exc:
            raise UnsupportedEventDependencyError(
                f"could not resolve annotation {annotation!r} for an event handler"
            ) from exc
    return annotation


def _annotated_depends_marker(annotation: Any) -> DependsMarker | None:
    if get_origin(annotation) is Annotated:
        for meta in get_args(annotation)[1:]:
            if isinstance(meta, DependsMarker):
                return meta
    return None


async def _resolve_dependency(marker: DependsMarker, overrides: Overrides) -> Any:
    provider = marker.dependency
    if provider is None:
        raise UnsupportedEventDependencyError(
            "Depends() requires an explicit provider for event handlers"
        )
    provider = overrides.get(provider, provider)
    if inspect.isclass(provider):
        raise UnsupportedEventDependencyError(
            f"class-callable dependencies are not supported: {provider!r}"
        )
    if inspect.isgeneratorfunction(provider) or inspect.isasyncgenfunction(provider):
        raise UnsupportedEventDependencyError(
            f"generator/teardown dependencies are not supported: {provider!r} "
            "(model teardown explicitly in EventContext)"
        )
    if not callable(provider):
        raise UnsupportedEventDependencyError(
            f"dependency provider is not callable: {provider!r}"
        )
    value = provider()
    if inspect.isawaitable(value):
        value = await value
    return value


async def resolve_and_call(
    handler: Callable[..., Any],
    event: RuntimeEvent,
    *,
    context_factory: ContextFactory,
    overrides: Overrides,
) -> None:
    """Resolve a handler's declared dependencies and invoke it.

    Asserts the handler returns ``None`` — all effects must go through
    ``Depends``/publishers, never the return value.
    """

    signature = inspect.signature(handler)
    kwargs: dict[str, Any] = {}
    for name, param in signature.parameters.items():
        # 1. Depends via default — detected without resolving the annotation.
        if isinstance(param.default, DependsMarker):
            kwargs[name] = await _resolve_dependency(param.default, overrides)
            continue
        annotation = _resolve_annotation(param.annotation, handler)
        # 2. Annotated[T, Depends(...)].
        marker = _annotated_depends_marker(annotation)
        if marker is not None:
            kwargs[name] = await _resolve_dependency(marker, overrides)
            continue
        if get_origin(annotation) is Annotated:
            annotation = get_args(annotation)[0]
        # 3. EventContext.
        if annotation is EventContext:
            kwargs[name] = context_factory(event)
            continue
        # 4. The event itself.
        if (
            isinstance(annotation, type)
            and issubclass(annotation, RuntimeEvent)
            and isinstance(event, annotation)
        ):
            kwargs[name] = event
            continue
        if annotation is Request:
            raise UnsupportedEventDependencyError(
                "fastapi.Request is not available to event handlers"
            )
        raise UnsupportedEventDependencyError(
            f"unsupported event-handler parameter {name!r}: {param.annotation!r}"
        )

    # Support both sync and async handlers (FastAPI parity): call, then await
    # only if the result is awaitable. A plain ``def`` handler returning None
    # must not be ``await``-ed.
    result = handler(**kwargs)
    if inspect.isawaitable(result):
        result = await result
    if result is not None:
        raise EventHandlerReturnError(
            f"event handler {getattr(handler, '__qualname__', handler)!r} "
            "returned non-None; handlers must return None"
        )
