"""Runtime helpers for loading local skills defensively."""

from __future__ import annotations

import copy
import os
import re
import stat
import warnings
from collections.abc import Callable, Collection, Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import structlog
import yaml
from local_runtime.harness.context_tokens import SKILLS_SOURCE_ID
from local_runtime.runtime_bundle import get_runtime_bundle_item_directory
from local_runtime.skills.bundled import is_bundled_skill_path
from local_runtime.skills.discovery_cache import (
    SKIPPED_SKILL_SUBDIRS,
    hidden_folder,
    skill_directory_cache,
    walk_tree,
)
from pydantic_ai import RunContext
from pydantic_ai.messages import ModelMessage, ToolReturnPart
from pydantic_ai.toolsets import AbstractToolset, WrapperToolset
from pydantic_ai_skills import SkillsDirectory, SkillsToolset
from pydantic_ai_skills.directory import (
    validate_skill_metadata,
)
from pydantic_ai_skills.exceptions import SkillNotFoundError, SkillValidationError
from pydantic_ai_skills.local import (
    CallableSkillScriptExecutor,
    LocalSkillScriptExecutor,
    create_file_based_resource,
    create_file_based_script,
)
from pydantic_ai_skills.toolset import _INSTRUCTION_SKILLS_HEADER
from pydantic_ai_skills.types import Skill

logger = structlog.get_logger(__name__)

_FRONTMATTER_RE = re.compile(r"^---\s*\n(.*?)^---\s*\n", re.DOTALL | re.MULTILINE)
_QUOTED_SCALAR_RE = re.compile(
    r"^(\s*[^#\s][^:\n]*:\s*)([\"'])(.*)(\2)(\s*(?:#.*)?$)$"
)
_READ_ONLY_TOOL_METADATA = {"annotations": {"readOnlyHint": True, "destructiveHint": False}}
# The `<skill><name>…</name>` that opens each skill `load_skill` returns.
_LOADED_SKILL_NAME_RE = re.compile(r"<skill>\s*<name>([^<\n]+)</name>")


HiddenSkills = Callable[[RunContext[Any]], Collection[str]]

# find-skills' install.py waits for a whole skill download, which can take
# longer than the library's 30 s default for scripts.
FIND_SKILLS_SCRIPT_TIMEOUT_SECONDS = 600
_FIND_SKILLS = "find-skills"
_INSTALL_SCRIPT = "scripts/install.py"
# skill-submit's script uploads a zip of up to 20 MB, which also outlasts 30 s.
_LONG_RUNNING_SKILLS = (_FIND_SKILLS, "skill-submit")


def build_skills_toolset(
    directories: Iterable[Path | str],
    *,
    hidden_skills: HiddenSkills | None = None,
    refresh: bool = False,
) -> SkillsToolset:
    """Build a ``SkillsToolset`` that skips or repairs bad local skill files.

    ``hidden_skills`` names, per run, skills that run must not see — for
    example skills gated on an integration the run does not have.
    ``refresh`` rescans every directory instead of trusting the discovery
    cache: a watcher or a manual reload has seen a change, possibly one the
    cache's fingerprint cannot (a timestamp-preserving in-place edit).
    """
    long_running = {
        found.resolve()
        for skill_id in _LONG_RUNNING_SKILLS
        if (found := get_runtime_bundle_item_directory("skill", skill_id)) is not None
    }
    safe_directories = [
        TolerantSkillsDirectory(
            path=directory,
            script_executor=LocalSkillScriptExecutor(timeout=FIND_SKILLS_SCRIPT_TIMEOUT_SECONDS)
            if Path(directory).expanduser().resolve() in long_running
            else None,
            refresh=refresh,
        )
        for directory in directories
    ]
    # The id attributes the listing to skills in the context breakdown.
    return CompactSkillsToolset(
        directories=safe_directories, hidden_skills=hidden_skills, id=SKILLS_SOURCE_ID
    )


def is_find_skills_install(tool_name: str, tool_args: dict[str, Any]) -> bool:
    return (
        tool_name == "run_skill_script"
        and tool_args.get("skill_name") == _FIND_SKILLS
        and str(tool_args.get("script_name") or "").strip() == _INSTALL_SCRIPT
    )


def with_install_approval(toolset: AbstractToolset[Any], *, interactive: bool = True) -> AbstractToolset[Any]:
    """The skills toolset as agents get it: find-skills' install needs approval.

    The standard approval layer, like the console's, so it follows the
    composer's mode: "Ask for approval" asks the user, and in auto mode the
    reviewer decides. Every other skill script runs as before.

    Where nobody can approve (SDK sessions), install isn't offered at all, as
    on master: the agent gets a plain answer instead of an approval request
    that would fail the turn, or an auto-mode approval with no user present.
    """
    if not interactive:
        return _NoInstall(toolset)
    return toolset.approval_required(lambda ctx, tool_def, tool_args: is_find_skills_install(tool_def.name, tool_args))


class _NoInstall(WrapperToolset[Any]):
    async def call_tool(self, name: str, tool_args: dict[str, Any], ctx: Any, tool: Any) -> Any:
        if is_find_skills_install(name, tool_args):
            return "Not installed: installing needs the user's approval. Install it from the Marketplace in the Cairnly app."
        return await super().call_tool(name, tool_args, ctx, tool)


class CompactSkillsToolset(SkillsToolset):
    """A ``SkillsToolset`` whose system-prompt listing is name and description only.

    The stock listing also prints every skill's absolute directory as
    ``<uri>`` — for a bundled skill a long site-packages path, about a third of
    the entry's tokens, paid on every request. ``load_skill`` still returns the
    location once the model actually needs it.
    """

    def __init__(
        self, *args: Any, hidden_skills: HiddenSkills | None = None, **kwargs: Any
    ) -> None:
        super().__init__(*args, **kwargs)
        self._hidden_skills = hidden_skills
        # Listing, loading, and reading a skill's files only read local text.
        # Declaring that the way MCP servers do lets Auto mode skip its
        # classifier call for them (the floor and injection probe still run),
        # as it already does for a guide read through a classified shell read.
        # `run_skill_script` executes code and stays reviewed.
        for name in ("list_skills", "load_skill", "read_skill_resource"):
            tool = self.tools.get(name)
            if tool is not None:
                tool.metadata = {**(tool.metadata or {}), **_READ_ONLY_TOOL_METADATA}

    def _hidden(self, ctx: RunContext[Any]) -> Collection[str]:
        return self._hidden_skills(ctx) if self._hidden_skills is not None else ()

    async def get_instructions(self, ctx: RunContext[Any]) -> str | None:
        hidden = self._hidden(ctx)
        visible = [skill for skill in self.skills.values() if skill.name not in hidden]
        if not visible:
            return None
        skills_list = "\n".join(
            f"<skill>\n<name>{skill.name}</name>\n"
            f"<description>{skill.description}</description>\n</skill>"
            for skill in sorted(visible, key=lambda s: s.name)
        )
        template = self._instruction_template or _INSTRUCTION_SKILLS_HEADER
        return template.format(skills_list=skills_list)

    async def call_tool(
        self, name: str, tool_args: dict[str, Any], ctx: RunContext[Any], tool: Any
    ) -> Any:
        hidden = self._hidden(ctx)
        skill_name = tool_args.get("skill_name")
        if skill_name in hidden:
            # The same answer as for a name that does not exist at all.
            raise SkillNotFoundError(f"Skill '{skill_name}' not found.")
        result = await super().call_tool(name, tool_args, ctx, tool)
        if name == "list_skills" and hidden and isinstance(result, dict):
            result = {key: value for key, value in result.items() if key not in hidden}
        if name == "load_skill" and isinstance(skill_name, str) and isinstance(result, str):
            result = await self._with_required_skills(skill_name, result, ctx, tool, hidden)
        return result

    async def _with_required_skills(
        self,
        skill_name: str,
        loaded: str,
        ctx: RunContext[Any],
        tool: Any,
        hidden: Collection[str],
    ) -> str:
        """Deliver the skills a bundled skill builds on, ahead of it.

        A skill names them in its frontmatter as `metadata.requires.skills`,
        a common convention for skill families built on a shared base. For our own
        bundled skills, such as the artifact-* skills on artifact-base, the
        shared rules must not depend on the model choosing to load them, so
        `load_skill` returns them first, once per conversation. Anyone else's
        `requires` stays advice: a third-party skill may ask the model not to
        read its shared base up front.
        """
        skill = self.skills.get(skill_name)
        if skill is None or skill.uri is None or not is_bundled_skill_path(Path(skill.uri)):
            return loaded
        already = _loaded_skill_names(ctx.messages)
        bases: list[str] = []
        for required in _required_skills(skill):
            if required == skill_name or required in hidden or required in already:
                continue
            if required not in self.skills:
                continue
            base = await super().call_tool("load_skill", {"skill_name": required}, ctx, tool)
            bases.append(base)
            already.add(required)
        return "\n".join([*bases, loaded]) if bases else loaded


def _required_skills(skill: Skill) -> list[str]:
    # The loader keeps every extra frontmatter key, so `metadata:` sits under "metadata".
    metadata = (skill.metadata or {}).get("metadata")
    requires = metadata.get("requires") if isinstance(metadata, dict) else None
    names = requires.get("skills") if isinstance(requires, dict) else None
    return [name for name in names if isinstance(name, str)] if isinstance(names, list) else []


def _loaded_skill_names(messages: Iterable[ModelMessage]) -> set[str]:
    """Skills whose instructions an earlier `load_skill` already put in this conversation."""
    names: set[str] = set()
    for message in messages:
        for part in message.parts:
            if not isinstance(part, ToolReturnPart) or part.tool_name != "load_skill":
                continue
            if isinstance(part.content, str):
                names.update(_LOADED_SKILL_NAME_RE.findall(part.content))
    return names


class TolerantSkillsDirectory(SkillsDirectory):
    """A ``SkillsDirectory`` variant that does not let one bad skill break all skills."""

    def __init__(
        self,
        *,
        path: str | Path,
        validate: bool = True,
        max_depth: int | None = 3,
        script_executor: LocalSkillScriptExecutor | CallableSkillScriptExecutor | None = None,
        refresh: bool = False,
    ) -> None:
        self._path = Path(path).expanduser().resolve()
        self._validate = validate
        self._max_depth = max_depth
        self._script_executor = script_executor or LocalSkillScriptExecutor()
        self._skills = self._discover(refresh)

    def get_skills(self) -> dict[str, Skill]:
        # ``SkillsToolset`` asks again right after construction: answer with
        # what this directory already found instead of scanning it twice.
        return dict(self._skills)

    def _discover(self, refresh: bool) -> dict[str, Skill]:
        def discover() -> tuple[list[_SkillSpec], set[str] | None]:
            read_failures: list[Path] = []
            found: list[Path] = []
            specs = discover_skill_specs(
                self._path,
                validate=self._validate,
                max_depth=self._max_depth,
                read_failures=read_failures,
                found_files=found,
            )
            # A skill skipped because it could not be read (permissions, a
            # file still being written) may be readable on the next build
            # without any change the fingerprint can see: never cache that.
            # The cache checks the rest: that this scan found every SKILL.md
            # the tree has (not one an installer renamed away and back).
            if read_failures:
                return specs, None
            return specs, {os.fspath(f) for f in found}

        # The cache holds plain data; every build gets its own Skill objects,
        # resources and scripts, bound to its own executor.
        specs = skill_directory_cache.get_or_discover(
            self._path,
            (self._path, self._validate, self._max_depth),
            discover,
            max_depth=self._max_depth,
            force=refresh,
        )
        skills = [_build_skill(spec, self._script_executor) for spec in specs]
        return {skill.uri: skill for skill in skills if skill.uri is not None}


@dataclass(frozen=True)
class _SkillSpec:
    """What discovery read for one skill: plain data, safe to cache and share."""

    name: str
    description: str
    content: str
    license: Any
    compatibility: Any
    #: The skill folder as found under the scanned directory, unresolved:
    #: ``_build_skill`` resolves it (a symlinked skill may have moved).
    folder: str
    metadata: dict[str, Any] | None
    #: ``(name, path)`` candidates, unresolved: ``_build_skill`` resolves them.
    resources: tuple[tuple[str, str], ...]
    scripts: tuple[tuple[str, str], ...]


def _build_skill(
    spec: _SkillSpec,
    executor: LocalSkillScriptExecutor | CallableSkillScriptExecutor,
) -> Skill:
    """A fresh ``Skill`` (everything mutable its own) for one build.

    Resource and script paths are resolved and checked against the skill
    folder here, on every build, not when they were cached: a symlink can be
    retargeted (even outside the skill) without any change the fingerprint
    sees, and nothing outside the skill may be read or run.
    """
    folder = Path(spec.folder).resolve()
    resources = []
    for name, path in spec.resources:
        resolved = _inside(Path(path), folder, "Resource")
        if resolved is not None:
            resources.append(create_file_based_resource(name=name, uri=str(resolved)))
    scripts = []
    for name, path in spec.scripts:
        resolved = _inside(Path(path), folder, "Script")
        if resolved is not None:
            scripts.append(create_file_based_script(
                name=name, uri=str(resolved), skill_name=spec.name, executor=executor,
            ))
    return Skill(
        name=spec.name,
        description=spec.description,
        content=spec.content,
        license=copy.deepcopy(spec.license),
        compatibility=copy.deepcopy(spec.compatibility),
        uri=str(folder),
        resources=resources,
        scripts=scripts,
        metadata=copy.deepcopy(spec.metadata),
    )


# The searches below mirror pydantic_ai_skills 0.5.1's private
# ``_find_skill_files``, ``_discover_resources`` and ``_discover_scripts``,
# recording the errors its globs drop, so that the cache fingerprint can cover
# exactly what they read. One deliberate difference: the ``SKILL.md`` search
# does not enter hidden folders (``hidden_folder``). Parity tests in
# tests/skills/test_discovery_cache.py run both over the same tree and fail if
# an upgrade changes the library's rules.
_RESOURCE_EXTENSIONS = (".md", ".json", ".yaml", ".yml", ".csv", ".xml", ".txt")


def _suffix_match(name: str, suffix: str) -> bool:
    # Windows globbing ignores case, as the library's globs did there.
    return name.lower().endswith(suffix) if os.name == "nt" else name.endswith(suffix)


def _resource_specs(skill_folder: Path, errors: list[OSError]) -> tuple[tuple[str, str], ...]:
    """Resource candidates as ``(name, path)``, as the library's ``rglob`` finds them.

    Same rules as ``pydantic_ai_skills.directory._discover_resources`` (any
    entry other than ``SKILL.md`` named ``*.md``, ``*.json``, … in any
    subfolder, symlinked folders not entered) except that it does not
    descend into ``SKIPPED_SKILL_SUBDIRS``: a skill carrying ``node_modules``
    otherwise lists every README in it as one of its resources. Folders that
    could not be listed are added to ``errors`` (``glob`` drops them silently).
    """
    found: dict[str, list[Path]] = {ext: [] for ext in _RESOURCE_EXTENSIONS}
    for current, dirs, files in walk_tree(str(skill_folder), errors, skip=SKIPPED_SKILL_SUBDIRS):
        for name in sorted([*files, *dirs]):
            if name.upper() == "SKILL.MD":
                continue
            for ext in _RESOURCE_EXTENSIONS:
                if _suffix_match(name, ext):
                    found[ext].append(Path(current) / name)
                    break
    return tuple(
        (path.relative_to(skill_folder).as_posix(), str(path))
        for ext in _RESOURCE_EXTENSIONS
        for path in found[ext]
    )


def _script_specs(skill_folder: Path, errors: list[OSError]) -> tuple[tuple[str, str], ...]:
    """Script candidates as ``(name, path)``: ``*.py`` in the skill and in ``scripts/``.

    As ``pydantic_ai_skills.directory._discover_scripts``: ``__init__.py``
    excluded, a symlinked ``scripts`` folder followed. Folders that could not
    be listed are added to ``errors``.
    """
    scripts: list[tuple[str, str]] = []
    scripts_dir = skill_folder / "scripts"
    for folder in (skill_folder, scripts_dir):
        if folder is scripts_dir and not _is_dir(scripts_dir, errors):
            continue
        for entry in sorted(_listdir(folder, errors), key=lambda e: e.name):
            if entry.name != "__init__.py" and _suffix_match(entry.name, ".py"):
                path = folder / entry.name
                scripts.append((path.relative_to(skill_folder).as_posix(), str(path)))
    return tuple(scripts)


def _exists(path: Path, errors: list[OSError]) -> bool:
    """Whether ``path`` exists, recording errors other than plain absence.

    ``os.path.exists`` reports a permission error as "absent", which would
    let a scan that could not see a skill be cached as complete.
    """
    try:
        path.stat()
    except (FileNotFoundError, NotADirectoryError):
        return False
    except OSError as exc:
        errors.append(exc)
        return False
    return True


def _is_dir(path: Path, errors: list[OSError]) -> bool:
    try:
        return stat.S_ISDIR(path.stat().st_mode)
    except (FileNotFoundError, NotADirectoryError):
        return False
    except OSError as exc:
        errors.append(exc)
        return False


def _listdir(folder: Path, errors: list[OSError]) -> list[os.DirEntry[str]]:
    try:
        with os.scandir(folder) as it:
            return list(it)
    except OSError as exc:
        errors.append(exc)
        return []


def _skill_files(root: Path, max_depth: int | None, errors: list[OSError]) -> list[Path]:
    """``SKILL.md`` files as the library's ``_find_skill_files`` finds them, errors kept.

    ``max_depth`` levels of ``*/`` patterns (symlinked folders followed, as
    those globs do), or with no limit ``**/SKILL.md`` (symlinked folders not
    entered). Unlike those globs, hidden folders below ``root`` are not
    entered. ``glob`` drops folders it cannot list; this records them.
    """
    found: list[Path] = []
    if max_depth is None:
        for current, _dirs, _files in walk_tree(str(root), errors, skip_hidden=True):
            if _exists(Path(current) / "SKILL.md", errors):
                found.append(Path(current) / "SKILL.md")
        return found
    level = [root]
    for depth in range(max_depth + 1):
        next_level: list[Path] = []
        for folder in level:
            # A literal pattern segment matches by existence, as glob's does
            # (so case-insensitive file systems match ``skill.md`` too).
            if _exists(folder / "SKILL.md", errors):
                found.append(folder / "SKILL.md")
            if depth == max_depth:
                continue
            for entry in _listdir(folder, errors):
                try:
                    if entry.is_dir() and not hidden_folder(entry.name):
                        next_level.append(folder / entry.name)
                except OSError as exc:
                    errors.append(exc)
        level = sorted(next_level)
    return found


def _inside(path: Path, folder: Path, kind: str) -> Path | None:
    """``path`` resolved, or ``None`` (with the library's warning) if it escapes ``folder``."""
    resolved = path.resolve()
    try:
        resolved.relative_to(folder)
    except ValueError:
        warnings.warn(
            f"{kind} '{path}' resolves outside skill directory (symlink escape detected). Skipping.",
            UserWarning,
            stacklevel=3,
        )
        return None
    return resolved


def discover_skills_tolerant(
    path: str | Path,
    validate: bool = True,
    max_depth: int | None = 3,
    script_executor: LocalSkillScriptExecutor | CallableSkillScriptExecutor | None = None,
) -> list[Skill]:
    """Discover skills, skipping only the malformed skill that failed to load."""
    executor = script_executor or LocalSkillScriptExecutor()
    return [
        _build_skill(spec, executor)
        for spec in discover_skill_specs(path, validate=validate, max_depth=max_depth)
    ]


def discover_skill_specs(
    path: str | Path,
    validate: bool = True,
    max_depth: int | None = 3,
    read_failures: list[Path] | None = None,
    found_files: list[Path] | None = None,
) -> list[_SkillSpec]:
    """What discovery reads for each skill under ``path``, skipping only bad skills.

    ``found_files`` receives every ``SKILL.md`` the search found, read or not.

    Anything that could not be read or listed (a ``SKILL.md``, a skill's
    folders) is appended to ``read_failures``: the result is then incomplete
    and must not be cached.
    """
    specs: list[_SkillSpec] = []
    dir_path = Path(path).expanduser().resolve()

    if not dir_path.exists() or not dir_path.is_dir():
        return specs

    errors: list[OSError] = []
    files = _skill_files(dir_path, max_depth, errors)
    if found_files is not None:
        found_files.extend(files)
    for skill_file in files:
        try:
            spec = _read_skill_spec(skill_file, validate, errors)
        except SkillValidationError as exc:
            _warn_skipped_skill(skill_file, exc)
            continue
        except IsADirectoryError as exc:
            _warn_skipped_skill(skill_file, exc)  # stable: not a read failure
            continue
        except OSError as exc:
            errors.append(exc)
            _warn_skipped_skill(skill_file, exc)
            continue
        except (ValueError, KeyError, TypeError) as exc:
            _warn_skipped_skill(skill_file, exc)
            continue

        if spec is not None:
            specs.append(spec)

    if errors:
        logger.warning(
            "Skill discovery could not read everything; not caching this scan",
            directory=str(dir_path),
            errors=[f"{getattr(e, 'filename', '') or ''}: {e.strerror or e}" for e in errors[:5]],
        )
        if read_failures is not None:
            read_failures.extend(Path(getattr(e, "filename", "") or dir_path) for e in errors)
    return specs


def _read_skill_spec(skill_file: Path, validate: bool, errors: list[OSError]) -> _SkillSpec | None:
    skill_folder = skill_file.parent
    content = skill_file.read_text(encoding="utf-8")
    frontmatter, instructions = _parse_skill_md_tolerant(content, uri=str(skill_file))

    name = frontmatter.get("name")
    description = frontmatter.get("description", "")

    if not name:
        if validate:
            warnings.warn(
                f'Skipping skill at {skill_file}: missing required "name" field.',
                UserWarning,
                stacklevel=3,
            )
            return None
        name = skill_folder.name

    if not isinstance(name, str):
        raise SkillValidationError(f'Skill at {skill_file} has non-string "name" field.')
    if description is None:
        description = ""
    elif not isinstance(description, str):
        description = str(description)

    metadata = {
        k: v
        for k, v in frontmatter.items()
        if k not in ("name", "description", "license", "compatibility")
    }

    if validate:
        validate_skill_metadata(frontmatter, instructions, uri=str(skill_folder.resolve()))

    return _SkillSpec(
        name=name,
        description=description,
        content=instructions,
        license=frontmatter.get("license"),
        compatibility=frontmatter.get("compatibility"),
        folder=str(skill_folder),
        metadata=copy.deepcopy(metadata) if metadata else None,
        resources=_resource_specs(skill_folder, errors),
        scripts=_script_specs(skill_folder, errors),
    )


def _parse_skill_md_tolerant(content: str, *, uri: str | None = None) -> tuple[dict[str, Any], str]:
    match = _FRONTMATTER_RE.search(content)
    if not match:
        return {}, content.strip()

    frontmatter_yaml = match.group(1).strip()
    instructions = content[match.end() :].strip()

    if not frontmatter_yaml:
        return {}, instructions

    try:
        return _coerce_frontmatter(yaml.safe_load(frontmatter_yaml), uri), instructions
    except yaml.YAMLError as first_exc:
        escaped = _escape_quoted_scalar_quotes(frontmatter_yaml)
        if escaped != frontmatter_yaml:
            try:
                frontmatter = _coerce_frontmatter(yaml.safe_load(escaped), uri)
            except yaml.YAMLError:
                pass
            else:
                logger.warning(
                    "Recovered malformed skill YAML frontmatter",
                    skill_file=uri,
                    error=str(first_exc),
                )
                return frontmatter, instructions
        raise SkillValidationError(f"Failed to parse YAML frontmatter: {first_exc}") from first_exc


def _coerce_frontmatter(value: Any, uri: str | None) -> dict[str, Any]:
    if value is None:
        return {}
    if not isinstance(value, dict):
        location = f" at {uri}" if uri else ""
        raise SkillValidationError(f"Skill frontmatter{location} must be a YAML mapping.")
    return value


def _escape_quoted_scalar_quotes(frontmatter_yaml: str) -> str:
    return "\n".join(_escape_quoted_scalar_line(line) for line in frontmatter_yaml.splitlines())


def _escape_quoted_scalar_line(line: str) -> str:
    match = _QUOTED_SCALAR_RE.match(line)
    if match is None:
        return line

    prefix, quote, body, _closing, suffix = match.groups()
    if quote == '"':
        body = _escape_unescaped_double_quotes(body)
    else:
        body = _escape_unescaped_single_quotes(body)
    return f"{prefix}{quote}{body}{quote}{suffix}"


def _escape_unescaped_double_quotes(value: str) -> str:
    out: list[str] = []
    backslashes = 0
    for char in value:
        if char == '"' and backslashes % 2 == 0:
            out.append('\\"')
            backslashes = 0
            continue

        out.append(char)
        if char == "\\":
            backslashes += 1
        else:
            backslashes = 0
    return "".join(out)


def _escape_unescaped_single_quotes(value: str) -> str:
    out: list[str] = []
    index = 0
    while index < len(value):
        char = value[index]
        if char == "'":
            if index + 1 < len(value) and value[index + 1] == "'":
                out.append("''")
                index += 2
            else:
                out.append("''")
                index += 1
            continue

        out.append(char)
        index += 1
    return "".join(out)


def _warn_skipped_skill(skill_file: Path, exc: BaseException) -> None:
    warnings.warn(f"Skipping invalid skill at {skill_file}: {exc}", UserWarning, stacklevel=2)
    logger.warning("Skipping invalid skill", skill_file=str(skill_file), error=str(exc))
