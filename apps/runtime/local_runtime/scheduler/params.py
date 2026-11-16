"""Parameter plans: how a job's, ``when``'s or watermark's parameters are
resolved (``Depends(...)`` services, a :class:`JobContext`), worked out at
declaration.
"""

from __future__ import annotations

import inspect
from collections.abc import Callable
from typing import Annotated, Any, get_args, get_origin

from fastapi.params import Depends as DependsMarker

from local_runtime.scheduler import shared
from local_runtime.scheduler.contracts import TaskRegistrationError
from local_runtime.scheduler.job_context import JobContext

#: Plan entry for a ``JobContext`` parameter (a ``Depends`` marker otherwise).
_CONTEXT = object()
#: An annotation that could not be evaluated at declaration.
_UNRESOLVED = object()


def _declare_parameters(
    job_id: str, func: Callable[..., object], *, what: str = "scheduled tasks"
) -> None:
    """Check ``func``'s signature at declaration and keep its plan, so a bad
    parameter fails the import, not the first firing at 03:15."""
    shared._plans[func] = _parameter_plan(job_id, func, what=what)


def _parameter_plan(job_id: str, func: Callable[..., object], *, what: str) -> dict[str, Any]:
    """Map each parameter ``func`` needs filled to a ``Depends`` marker or
    :data:`_CONTEXT`. A run takes only a job id, so nothing else can supply
    an argument at fire time; the shapes mirror event handlers'.
    """
    plan: dict[str, Any] = {}
    for name, parameter in inspect.signature(func).parameters.items():
        if parameter.kind in (inspect.Parameter.VAR_POSITIONAL, inspect.Parameter.VAR_KEYWORD):
            continue
        entry: Any = None
        if isinstance(parameter.default, DependsMarker):
            entry = parameter.default  # decided without evaluating the annotation
        else:
            annotation = _evaluate_annotation(parameter.annotation, func)
            if get_origin(annotation) is Annotated:
                markers = [m for m in get_args(annotation)[1:] if isinstance(m, DependsMarker)]
                entry = markers[0] if markers else None
                annotation = get_args(annotation)[0]
            if entry is None and annotation is JobContext:
                entry = _CONTEXT
        if entry is None:
            if parameter.default is not inspect.Parameter.empty:
                continue  # optional: left at its default
            raise TaskRegistrationError(
                f"Job {job_id!r}: {what} take no arguments other than Depends(...) "
                f"services and a JobContext, but {getattr(func, '__qualname__', func)} "
                f"requires {name}"
            )
        if parameter.kind is inspect.Parameter.POSITIONAL_ONLY:
            raise TaskRegistrationError(
                f"Job {job_id!r}: parameter {name!r} is filled by keyword, so it cannot "
                "be positional-only"
            )
        if isinstance(entry, DependsMarker) and entry.dependency is None:
            raise TaskRegistrationError(
                f"Job {job_id!r}: Depends() on {name!r} needs an explicit provider"
            )
        if isinstance(entry, DependsMarker) and (reason := _unsupported_provider(entry.dependency)):
            raise TaskRegistrationError(f"Job {job_id!r}: provider for {name!r} {reason}")
        plan[name] = entry
    return plan


def _unsupported_provider(provider: Any) -> str | None:
    """Why ``provider`` cannot serve a job, or ``None`` — the same shapes the
    event bus refuses for handlers (``event_bus/dependencies.py``)."""
    if inspect.isclass(provider):
        return "is a class: it would build a new instance on every firing"
    if inspect.isgeneratorfunction(provider) or inspect.isasyncgenfunction(provider):
        return "is a generator: its teardown would never run"
    if not callable(provider):
        return "is not callable"
    return None


def _evaluate_annotation(annotation: Any, func: Callable[..., object]) -> Any:
    """A (possibly PEP 563 string) annotation, evaluated in ``func``'s module —
    so a ``JobContext`` or ``Annotated[..., Depends(...)]`` parameter needs
    those names importable at runtime, not only under ``TYPE_CHECKING``."""
    if not isinstance(annotation, str):
        return annotation
    try:
        return eval(annotation, getattr(func, "__globals__", {}))  # as typing.get_type_hints
    except Exception:
        return _UNRESOLVED
