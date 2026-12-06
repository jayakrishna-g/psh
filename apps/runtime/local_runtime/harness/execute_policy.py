"""Read-only shell command validation built on safecmd's Bash extractor.

Execution lives in the Runtime's own shell tools and ``ManagedShell``; approval
plumbing is the console capability's. This module only answers one question
before that execution path runs:
"is this command safe enough to auto-run in a read-only context?"

We intentionally do not import ``safecmd.core`` or read ``safecmd.ini``. The
core module owns a separate config file; Cairnly's user-facing policy surface is
``.cairnly/permissions.json``. We use safecmd's AST extraction and apply a
Cairnly-owned read-only allowlist to the commands, nested commands, command-bearing
flags, and redirect destinations safecmd extracts.
"""

from __future__ import annotations

import importlib
import json
import os
import shlex
import shutil
from collections.abc import Callable
from dataclasses import dataclass, field
from functools import lru_cache
from importlib import metadata, util
from pathlib import Path
from types import ModuleType
from typing import Any

from local_runtime.harness.bundled_bin import bundled_script, script_names

READ_ONLY_COMMANDS = """
cat, head, tail
ls
dir, findstr, where
grep, rg:--pre, fd:-x|--exec|-X|--exec-batch
find:-delete|-exec|-execdir|-ok|-okdir|-fprint|-fprint0|-fprintf|-fls
cut, wc, tr, column, jq
sort:-o|--output|-T|--temporary-directory|--compress-program|--random-source
uniq:noargs, nl
file, stat, du, df, which, whereis, type
md5, md5sum, shasum, sha1sum, sha256sum, cksum
diff, cmp, comm
date, cal, uptime, whoami, hostname, uname, ps
tree:-o
echo, printf, seq, basename, dirname, realpath, pwd, true, false
git blame, git cat-file, git config --get, git config --list
git describe, git diff:--output|--ext-diff|--textconv
git log:--output|--ext-diff|--textconv|--paginate
git ls-files, git ls-tree, git merge-base, git rev-parse, git shortlog
git branch:noargs:--unset-upstream|--edit-description|--set-upstream-to|--set-upstream|-u, git tag:noargs
git grep:-O|--open-files-in-pager, git worktree list, git stash show
git remote:add|remove|rename|rm|set-url|set-head|set-branches|prune|update
git reflog:expire|delete|drop
git show-ref, git for-each-ref, git cherry, git count-objects
git show:--output|--ext-diff|--textconv|--paginate, git stash list, git status
gh repo view:--web, gh issue list:--web, gh issue view:--web
gh pr list:--web, gh pr view:--web, gh pr status:--web, gh pr checks:--web
gh pr diff:--web, gh release list:--web, gh release view:--web
gh run list:--web, gh run view:--web, gh workflow list:--web
gh workflow view:--web, gh auth status, gh gist list:--web, gh gist view:--web
gh search:--web
npm list, npm ls, npm outdated, npm view, npm info, npm why
npm audit:fix, npm config list, npm config get, npm search
yarn list, yarn outdated, yarn why, yarn info, yarn config list, yarn config get
pnpm list:--fix-lockfile, pnpm ls:--fix-lockfile, pnpm outdated, pnpm why
pnpm config list, pnpm config get
bun pm ls, bun pm hash
pip list, pip show, pip freeze
pip3 list, pip3 show, pip3 freeze
uv pip list, uv pip show, uv pip freeze
python --version, python -V, python -m pip list, python -m pip show, python -m pip freeze
python3 --version, python3 -V, python3 -m pip list, python3 -m pip show, python3 -m pip freeze
node --version, npm --version, yarn --version, pnpm --version, bun --version, uv --version
docker ps, docker images, docker logs, docker inspect, docker stats, docker top
docker diff, docker history, docker version, docker info
xargs:exec=$0
"""

# Keep read-only execution genuinely read-only. ``/dev/null`` is allowed so
# common noise suppression like ``2>/dev/null`` does not force approval; ``NUL``
# is its Windows spelling (``2>nul``), needed for the same reason.
READ_ONLY_DESTS = "/dev/null, NUL, nul"

_POLICY_KEYS = ("add_cmds", "rm_cmds", "add_dests", "rm_dests")
_STDIO_SENTINELS = frozenset({"-"})

_PATH_READER_COMMANDS = frozenset(
    {
        "basename",
        "cat",
        "cksum",
        "cmp",
        "column",
        "comm",
        "cut",
        "df",
        "diff",
        "du",
        "fd",
        "file",
        "find",
        "grep",
        "head",
        "jq",
        "ls",
        "md5",
        "md5sum",
        "nl",
        "realpath",
        "rg",
        "sha1sum",
        "sha256sum",
        "shasum",
        "sort",
        "stat",
        "tail",
        "tree",
        "wc",
    }
)
_PATTERN_FIRST_COMMANDS = frozenset({"fd", "grep", "jq", "rg"})
_PATH_ONLY_FLAGS = frozenset({"--files"})

_FLAGS_WITH_VALUES_BY_COMMAND: dict[str, frozenset[str]] = {
    "column": frozenset(
        {
            "-H",
            "-N",
            "-O",
            "-R",
            "-T",
            "-W",
            "-E",
            "-o",
            "-s",
            "--output-separator",
            "--separator",
            "--table-columns",
            "--table-hide",
            "--table-name",
            "--table-noextreme",
            "--table-order",
            "--table-right",
            "--table-truncate",
            "--table-wrap",
        }
    ),
    "cut": frozenset(
        {
            "-b",
            "-c",
            "-d",
            "-f",
            "--bytes",
            "--characters",
            "--delimiter",
            "--fields",
            "--output-delimiter",
        }
    ),
    "diff": frozenset({"--label", "--palette"}),
    "fd": frozenset(
        {
            "-d",
            "-E",
            "-e",
            "-j",
            "-S",
            "-t",
            "--changed-before",
            "--changed-within",
            "--exact-depth",
            "--exclude",
            "--extension",
            "--format",
            "--max-depth",
            "--max-results",
            "--min-depth",
            "--owner",
            "--size",
            "--threads",
            "--type",
        }
    ),
    "find": frozenset(
        {
            "-amin",
            "-atime",
            "-cmin",
            "-ctime",
            "-gid",
            "-group",
            "-iname",
            "-ipath",
            "-iregex",
            "-iwholename",
            "-links",
            "-maxdepth",
            "-mindepth",
            "-mmin",
            "-mtime",
            "-name",
            "-newerat",
            "-newerct",
            "-newermt",
            "-path",
            "-perm",
            "-printf",
            "-regex",
            "-regextype",
            "-size",
            "-type",
            "-uid",
            "-user",
            "-wholename",
        }
    ),
    "du": frozenset(
        {
            "-B",
            "-d",
            "-t",
            "--block-size",
            "--exclude",
            "--max-depth",
            "--threshold",
            "--time-style",
        }
    ),
    "file": frozenset({"-e", "-F", "--exclude", "--separator"}),
    "grep": frozenset(
        {
            "-A",
            "-B",
            "-C",
            "-D",
            "-d",
            "-e",
            "-m",
            "--after-context",
            "--before-context",
            "--binary-files",
            "--context",
            "--devices",
            "--directories",
            "--exclude",
            "--exclude-dir",
            "--include",
            "--label",
            "--max-count",
            "--regexp",
        }
    ),
    "head": frozenset({"-c", "-n", "--bytes", "--lines"}),
    "jq": frozenset({"-L", "--arg", "--argjson"}),
    "ls": frozenset(
        {
            "--block-size",
            "--format",
            "--hide",
            "--ignore",
            "--indicator-style",
            "--quoting-style",
            "--sort",
            "--time",
        }
    ),
    "rg": frozenset(
        {
            "-A",
            "-B",
            "-C",
            "-e",
            "-g",
            "-j",
            "-m",
            "-t",
            "-T",
            "--after-context",
            "--before-context",
            "--colors",
            "--context",
            "--encoding",
            "--engine",
            "--glob",
            "--iglob",
            "--max-count",
            "--path-separator",
            "--regexp",
            "--sort",
            "--sortr",
            "--threads",
            "--type",
            "--type-not",
        }
    ),
    "nl": frozenset({"-b", "-d", "-f", "-h", "-i", "-l", "-n", "-s", "-v", "-w"}),
    "sort": frozenset(
        {
            "-k",
            "-S",
            "-t",
            "--batch-size",
            "--buffer-size",
            "--field-separator",
            "--key",
            "--parallel",
        }
    ),
    "stat": frozenset({"-c", "--format", "--printf"}),
    "tree": frozenset({"-I", "-L", "-P"}),
    "tail": frozenset(
        {
            "-c",
            "-n",
            "-s",
            "--bytes",
            "--lines",
            "--pid",
            "--sleep-interval",
        }
    ),
}
_PATH_VALUE_FLAGS_BY_COMMAND: dict[str, frozenset[str]] = {
    "du": frozenset({"--files0-from"}),
    "fd": frozenset({"--base-directory", "--search-path"}),
    "file": frozenset({"-m", "--magic-file"}),
    "find": frozenset({"-anewer", "-cnewer", "-newer", "-samefile"}),
    "grep": frozenset({"-f", "--file"}),
    "jq": frozenset({"-f", "--from-file"}),
    "rg": frozenset({"-f", "--file", "--ignore-file"}),
}
_PATTERN_VALUE_FLAGS_BY_COMMAND: dict[str, frozenset[str]] = {
    "grep": frozenset({"-e", "--regexp", "-f", "--file"}),
    "jq": frozenset({"-f", "--from-file"}),
    "rg": frozenset({"-e", "--regexp", "-f", "--file"}),
}


@dataclass(frozen=True)
class CommandSpec:
    """Allowlist entry for one command prefix plus optional blocked flags."""

    name: tuple[str, ...]
    denied: frozenset[str] = frozenset()
    exec_flags: frozenset[str] = frozenset()
    dest_flags: frozenset[str] = frozenset()
    exec_pos: frozenset[int] = frozenset()
    dest_pos: frozenset[int] = frozenset()
    no_operands: bool = False
    """``noargs`` marker: only flag-style tokens may follow the command name.

    Used for commands whose bare/flag-only form is read-only but whose
    positional form mutates — e.g. ``git branch`` lists while
    ``git branch foo`` creates. Fail-closed: a flag value passed as a
    separate token counts as an operand and forces approval.
    """

    @classmethod
    def from_str(cls, raw: str) -> CommandSpec:
        parts = [p.strip() for p in raw.split(":")]
        if not parts or not parts[0]:
            raise ValueError("empty command spec")
        denied: list[str] = []
        exec_flags: list[str] = []
        dest_flags: list[str] = []
        exec_pos: list[int] = []
        dest_pos: list[int] = []
        no_operands = False
        for part in parts[1:]:
            if part.startswith("exec="):
                flags, pos = _split_flag_positions(part[5:].split("|"))
                exec_flags.extend(flags)
                exec_pos.extend(pos)
            elif part.startswith("dest="):
                flags, pos = _split_flag_positions(part[5:].split("|"))
                dest_flags.extend(flags)
                dest_pos.extend(pos)
            elif part == "noargs":
                no_operands = True
            elif part:
                denied.extend(part.split("|"))
        return cls(
            name=tuple(parts[0].split()),
            denied=frozenset(d for d in denied if d),
            exec_flags=frozenset(exec_flags),
            dest_flags=frozenset(dest_flags),
            exec_pos=frozenset(exec_pos),
            dest_pos=frozenset(dest_pos),
            no_operands=no_operands,
        )

    def __hash__(self) -> int:
        return hash(self.name)

    def __eq__(self, other: object) -> bool:
        return isinstance(other, CommandSpec) and self.name == other.name

    def matches(self, toks: list[str]) -> bool:
        if tuple(toks[: len(self.name)]) != self.name:
            return False
        for denied in self.denied:
            if denied in toks:
                return False
            if denied.startswith("--"):
                if any(tok.startswith(f"{denied}=") for tok in toks):
                    return False
            elif len(denied) == 2 and denied.startswith("-"):
                flag = denied[1]
                for tok in toks:
                    if (
                        tok.startswith("-")
                        and not tok.startswith("--")
                        and flag in tok[1:]
                    ):
                        return False
        if self.no_operands:
            for tok in toks[len(self.name):]:
                if not tok.startswith("-"):
                    return False
        return True


@dataclass(frozen=True)
class ExecutePolicyOperation:
    """One config overlay from permissions JSON."""

    add_cmds: tuple[str, ...] = ()
    rm_cmds: tuple[str, ...] = ()
    add_dests: tuple[str, ...] = ()
    rm_dests: tuple[str, ...] = ()

    @classmethod
    def from_mapping(cls, raw: dict[str, Any]) -> ExecutePolicyOperation:
        return cls(
            add_cmds=_as_tuple(raw.get("add_cmds")),
            rm_cmds=_as_tuple(raw.get("rm_cmds")),
            add_dests=_as_tuple(raw.get("add_dests")),
            rm_dests=_as_tuple(raw.get("rm_dests")),
        )


@dataclass(frozen=True)
class ExecutePolicyConfig:
    operations: tuple[ExecutePolicyOperation, ...] = field(default_factory=tuple)


@dataclass(frozen=True)
class ExecuteValidationResult:
    allowed: bool
    reason: str | None = None


Extractor = Callable[..., tuple[list[list[str]], set[str], list[tuple[Any, str]]]]


def load_execute_policy_config(
    *,
    project_file: Path | None,
    global_file: Path | None,
) -> ExecutePolicyConfig:
    """Load optional execute-policy overlays from permissions JSON files."""
    operations: list[ExecutePolicyOperation] = []
    # Global first, then project, so project add/rm entries win by being applied
    # last when effective allowlists are constructed.
    for path in (global_file, project_file):
        operation = _load_operation_from_file(path)
        if operation is not None:
            operations.append(operation)
    return ExecutePolicyConfig(operations=tuple(operations))


def validate_read_only_command(
    command: str,
    *,
    config: ExecutePolicyConfig | None = None,
    extractor: Extractor | None = None,
    workspace_root: str | os.PathLike[str] | None = None,
) -> ExecuteValidationResult:
    """Return whether ``command`` passes the read-only safecmd profile."""
    if not command.strip():
        return ExecuteValidationResult(False, "empty command")

    try:
        normalized_workspace_root = normalize_workspace_root(workspace_root)
        if extractor is None:
            invalid_shell = _validate_shell_ast(command)
            if invalid_shell is not None:
                return invalid_shell
        specs, dests = _effective_policy(config or ExecutePolicyConfig())
        exec_flags, dest_flags, exec_pos, dest_pos = _build_nested_arg_maps(specs)
        commands, ops, redirects = _extract_commands(
            command,
            extractor=extractor,
            exec_flags=exec_flags,
            dest_flags=dest_flags,
            exec_pos=exec_pos,
            dest_pos=dest_pos,
        )
        if "=" in ops:
            return ExecuteValidationResult(
                False,
                "environment assignments are not allowed in read-only execute",
            )
        # Every relative operand is checked against the workspace root. A ``cd``
        # only shifts the shell to a deeper directory *inside* the workspace
        # (its own target is validated the same way), and resolving a relative
        # path from a deeper base can only keep it inside the workspace when it
        # was already inside from the root — so the root is the strictest base
        # and a single root check is both sound and O(commands). (Tracking every
        # candidate cwd a ``;``/``||`` chain could leave behind was equivalent
        # and grew combinatorially with chained ``cd``s.)
        for toks in commands:
            if toks and toks[0] == "cd":
                cd_problem = _validate_cd(toks, normalized_workspace_root)
                if cd_problem is not None:
                    return ExecuteValidationResult(False, cd_problem)
                continue
            if not _is_allowed_command(toks, specs):
                return ExecuteValidationResult(
                    False,
                    f"command is not in the read-only allowlist: {' '.join(toks)}",
                )
            bad_dest = _disallowed_dest_arg(toks, specs, dests)
            if bad_dest is not None:
                return ExecuteValidationResult(
                    False,
                    f"destination is not in the read-only allowlist: {bad_dest}",
                )
            bad_path = _disallowed_workspace_path_arg(
                toks, normalized_workspace_root
            )
            if bad_path is not None:
                return ExecuteValidationResult(False, bad_path)
        for _op, dest in redirects:
            if not _is_allowed_dest(dest, dests):
                return ExecuteValidationResult(
                    False,
                    f"redirect destination is not in the read-only allowlist: {dest}",
                )
    except FileNotFoundError as exc:
        return ExecuteValidationResult(False, str(exc))
    except metadata.PackageNotFoundError:
        # The runtime is missing `safecmd` (a pyproject dependency). Every
        # shell command will fall through this path and look, misleadingly,
        # like a per-command permission denial. Say plainly that it's a
        # broken install so the user reinstalls the runtime instead of
        # fighting the permission system.
        return ExecuteValidationResult(
            False,
            "safecmd (the shell-command validator) is missing from this runtime install — "
            "reinstall/update the local runtime.",
        )
    except (OSError, ValueError, RuntimeError) as exc:
        return ExecuteValidationResult(False, str(exc))

    return ExecuteValidationResult(True)


@dataclass(frozen=True)
class ExecuteScope:
    """Decomposition of a shell command for permission-rule matching."""

    single_cd_safe: bool
    """True only when the command is exactly one real command, optionally
    preceded by ``cd`` into literal in-workspace directories, with no command
    substitutions, redirects, extra chained commands, env assignments, or
    function definitions."""
    effective: str
    """The single command's text with any leading ``cd`` prefix removed when
    ``single_cd_safe``; otherwise the original command verbatim."""
    subcommands: tuple[str, ...]
    """Every individual command in the chain as a joined string (``cd``
    included). Used to match ``deny``/``ask`` rules against each part so a
    denied sub-command anywhere in a chain still forces a prompt. Falls back to
    ``(command,)`` when the command cannot be parsed."""
    prefix_chain_ok: bool = False
    """True when a wildcard allow rule may match across a multi-command chain
    (banner ``echo`` + command + ``| head``): no env assignments, every ``cd``
    is in-workspace, and redirects (if any) only discard to ``/dev/null``."""


def _redirects_prefix_chain_ok(
    redirects: list[tuple[str, str]] | tuple[tuple[str, str], ...],
) -> bool:
    """Allow only discard redirects (``2>/dev/null``); block file writes."""
    for _op, dest in redirects:
        if dest not in {"/dev/null"}:
            return False
    return True


def extract_shell_commands(command: str) -> list[list[str]] | None:
    """Every simple-command argv in ``command``, via safecmd's bash AST.

    Returns ``None`` when the answer is unknowable: the parser is a lazily
    installed dependency (``runtime-lazy-safe-shell``) and may be absent, shfmt
    may be missing, or the command may simply not parse. A caller that gates on
    command content MUST treat ``None`` as opaque and fail closed.

    Note the extractor's known blind spot: a command substitution inside an
    assignment (``X=$(cmd)``) is dropped entirely rather than surfaced, so
    "``None`` or the returned argvs" is NOT a complete account of what the
    shell would run. Content-gating callers must pair this with a raw-string
    check of their own.
    """
    try:
        commands, _dests, _nodes = _extract_commands(
            command,
            extractor=None,
            exec_flags={},
            dest_flags={},
            exec_pos={},
            dest_pos={},
        )
    except (OSError, ValueError, RuntimeError, metadata.PackageNotFoundError):
        return None
    return commands


def analyze_execute_command(
    command: str,
    *,
    workspace_root: str | os.PathLike[str] | None = None,
    extractor: Extractor | None = None,
) -> ExecuteScope:
    """Decompose ``command`` for permission-rule matching.

    ``single_cd_safe`` lets allow-rules match narrowly: a broad pattern such as
    ``git rev-parse*`` can never auto-approve a chained or substituted command
    that merely *starts* with the pattern (``git rev-parse HEAD && curl … |
    sh``), a command that ``cd``s out of the workspace first, or a ``cd "$(…)"``
    whose "directory" runs code — the safecmd AST extractor surfaces all of
    those as extra commands. Fail-closed: any parse trouble yields
    ``single_cd_safe=False`` and ``subcommands=(command,)``.

    ``prefix_chain_ok`` is a separate gate for sticky ``prefix*`` allows on
    benign multi-command agent idioms (``echo \"===…===\" ; git diff … | head``)
    without letting ``git foo* && curl | sh`` through.
    """
    if not command.strip():
        return ExecuteScope(False, command, (command,), False)
    try:
        normalized_root = normalize_workspace_root(workspace_root)
        if extractor is None and _validate_shell_ast(command) is not None:
            return ExecuteScope(False, command, (command,), False)
        commands, _ops, redirects = _extract_commands(
            command,
            extractor=extractor,
            exec_flags={},
            dest_flags={},
            exec_pos={},
            dest_pos={},
        )
    except (OSError, ValueError, RuntimeError, metadata.PackageNotFoundError):
        return ExecuteScope(False, command, (command,), False)
    subcommands = tuple(" ".join(toks) for toks in commands if toks) or (command,)
    cds_ok = True
    non_cd: list[list[str]] = []
    for toks in commands:
        if toks and toks[0] == "cd":
            if _validate_cd(toks, normalized_root) is not None:
                cds_ok = False
                break
            continue
        non_cd.append(toks)
    # Env assignments (``NODE_ENV=test npm test``) used to set ``=`` in ops and
    # blocked sticky ``npm*`` / ``git*`` allows. Ignore them here — command
    # substitutions still appear as extra subcommands and fail matching.
    prefix_chain_ok = cds_ok and _redirects_prefix_chain_ok(redirects)
    if not cds_ok:
        return ExecuteScope(False, command, subcommands, False)
    if redirects and not _redirects_prefix_chain_ok(redirects):
        return ExecuteScope(False, command, subcommands, False)
    if len(non_cd) != 1 or redirects:
        # Multiple real commands and/or discard-only redirects: not
        # single_cd_safe, but may still be prefix_chain_ok.
        return ExecuteScope(False, command, subcommands, prefix_chain_ok)
    return ExecuteScope(True, " ".join(non_cd[0]), subcommands, prefix_chain_ok)


def normalize_workspace_root(
    workspace_root: str | os.PathLike[str] | None,
) -> str | None:
    if workspace_root is None:
        return None
    raw = os.fspath(workspace_root)
    if not raw:
        return None
    return os.path.abspath(os.path.normpath(raw))


def _split_flag_positions(values: list[str]) -> tuple[list[str], list[int]]:
    flags: list[str] = []
    positions: list[int] = []
    for value in values:
        value = value.strip()
        if not value:
            continue
        if value.startswith("$"):
            positions.append(int(value[1:]))
        else:
            flags.append(value)
    return flags, positions


def _as_tuple(value: Any) -> tuple[str, ...]:
    if value is None:
        return ()
    if isinstance(value, str):
        return tuple(
            item.strip()
            for item in value.replace("\n", ",").split(",")
            if item.strip()
        )
    if isinstance(value, list):
        return tuple(
            item.strip()
            for item in value
            if isinstance(item, str) and item.strip()
        )
    return ()


def _split_specs(values: tuple[str, ...]) -> set[CommandSpec]:
    specs: set[CommandSpec] = set()
    for value in values:
        specs.add(CommandSpec.from_str(value))
    return specs


def _replace_specs(specs: set[CommandSpec], replacements: set[CommandSpec]) -> None:
    specs.difference_update(replacements)
    specs.update(replacements)


def _effective_policy(config: ExecutePolicyConfig) -> tuple[set[CommandSpec], set[str]]:
    specs = _split_specs(_as_tuple(READ_ONLY_COMMANDS))
    dests = set(_as_tuple(READ_ONLY_DESTS))
    for operation in config.operations:
        specs.difference_update(_split_specs(operation.rm_cmds))
        _replace_specs(specs, _split_specs(operation.add_cmds))
        dests.difference_update(operation.rm_dests)
        dests.update(operation.add_dests)
    return specs, dests


def _build_nested_arg_maps(
    specs: set[CommandSpec],
) -> tuple[
    dict[str, frozenset[str]],
    dict[str, frozenset[str]],
    dict[str, frozenset[int]],
    dict[str, frozenset[int]],
]:
    exec_flags: dict[str, frozenset[str]] = {}
    dest_flags: dict[str, frozenset[str]] = {}
    exec_pos: dict[str, frozenset[int]] = {}
    dest_pos: dict[str, frozenset[int]] = {}
    for spec in specs:
        key = spec.name[0] if len(spec.name) == 1 else " ".join(spec.name)
        if spec.exec_flags:
            exec_flags[key] = spec.exec_flags
        if spec.dest_flags:
            dest_flags[key] = spec.dest_flags
        if spec.exec_pos:
            exec_pos[key] = spec.exec_pos
        if spec.dest_pos:
            dest_pos[key] = spec.dest_pos
    return exec_flags, dest_flags, exec_pos, dest_pos


def _extract_commands(
    command: str,
    *,
    extractor: Extractor | None,
    exec_flags: dict[str, frozenset[str]],
    dest_flags: dict[str, frozenset[str]],
    exec_pos: dict[str, frozenset[int]],
    dest_pos: dict[str, frozenset[int]],
) -> tuple[list[list[str]], set[str], list[tuple[Any, str]]]:
    if extractor is None:
        extractor = _load_safecmd_extractor()

    return extractor(
        command,
        shfmt=_locate_shfmt(),
        exec_flags=exec_flags,
        dest_flags=dest_flags,
        exec_pos=exec_pos,
        dest_pos=dest_pos,
    )


@lru_cache(maxsize=1)
def _load_safecmd_bashxtract() -> ModuleType:
    """Load ``safecmd.bashxtract`` without executing ``safecmd.__init__``.

    The package ``__init__`` imports ``safecmd.core``, which creates/reads the
    native safecmd config file. Cairnly deliberately avoids that config surface, so
    we load the extractor module directly from the installed distribution.
    """
    importlib.invalidate_caches()
    # safecmd's parser shells out to `shfmt`, including bare (unparameterized)
    # lookups when it builds its operator tables — so PATH must resolve it
    # before the module is exercised.
    _ensure_shfmt_on_path()
    module_path = _locate_safecmd_bashxtract()
    spec = util.spec_from_file_location("_cairnly_safecmd_bashxtract", module_path)
    if spec is None or spec.loader is None:
        raise RuntimeError("safecmd bash extractor could not be loaded")
    module = util.module_from_spec(spec)
    spec.loader.exec_module(module)
    # Rebinding the module global also caches safecmd's own internal calls
    # (``extract_commands`` and the operator-table samples resolve
    # ``parse_bash`` through it). This is our private copy of the module,
    # so nothing else sees the patch.
    vars(module)["parse_bash"] = _memoize_parse_bash(module.parse_bash)
    return module


# Distinct commands whose shfmt parse is kept. One execute permission check
# parses the same command 4 times (rule matching and the read-only check each
# validate, then extract), and agents repeat commands across turns.
_PARSE_CACHE_SIZE = 512


def _memoize_parse_bash(parse_bash: Callable[..., Any]) -> Callable[..., Any]:
    """Cache ``parse_bash`` results by ``(command, shfmt)``.

    Every uncached call spawns ``shfmt`` (about 30 ms on Windows, on the
    runtime's event loop). Parsing is a pure function of the command text,
    so repeats are served from memory. The cache holds the JSON text and each
    caller gets a freshly decoded AST, so no caller can mutate another's.
    Parse errors are not cached.
    """

    @lru_cache(maxsize=_PARSE_CACHE_SIZE)
    def _parse_json(cmd: str, shfmt: str) -> str:
        return json.dumps(parse_bash(cmd, shfmt=shfmt))

    def cached_parse_bash(cmd: str, shfmt: str = "shfmt") -> Any:
        return json.loads(_parse_json(cmd, shfmt))
    return cached_parse_bash


def _locate_safecmd_bashxtract() -> str:
    """Return the filesystem path to ``safecmd/bashxtract.py``.

    Prefer the installed distribution's metadata, but fall back to the import
    machinery. Some packaged / subagent runtimes strip the ``*.dist-info`` dir,
    so ``metadata.distribution`` raises ``PackageNotFoundError`` even though
    ``safecmd`` imports fine — which previously denied every command in those
    contexts ("No package metadata was found for safecmd"). ``find_spec``
    locates the package from its module search path without executing
    ``safecmd.__init__`` (which reads native config we deliberately avoid).
    """
    try:
        dist = metadata.distribution("safecmd")
        return str(dist.locate_file("safecmd/bashxtract.py"))
    except metadata.PackageNotFoundError:
        spec = util.find_spec("safecmd")
        locations = list(getattr(spec, "submodule_search_locations", None) or [])
        if spec is None or not locations:
            raise RuntimeError(
                "safecmd is not importable; cannot locate its bash extractor"
            ) from None
        return str(Path(locations[0]) / "bashxtract.py")


# shfmt-py installs ``shfmt.exe`` on Windows and a bare ``shfmt`` elsewhere.
# Probing only the extensionless name meant the bundled binary was never found
# on Windows: ``shutil.which`` misses it (its dir is not on PATH yet) and the
# fallback ``<venv>/Scripts/shfmt`` does not exist, so PATH was never extended
# and safecmd's parser raised "shfmt not found in PATH" for every command --
# denying all read-only execute, and every shell validation, on Windows.
def _shfmt_bin_names(os_name: str) -> tuple[str, ...]:
    """Names shfmt-py may install next to the interpreter on ``os_name``."""
    return script_names("shfmt", os_name)


def _bundled_shfmt() -> Path | None:
    """Path to the ``shfmt`` that shfmt-py installed with the interpreter."""
    return bundled_script(_shfmt_bin_names(os.name))


@lru_cache(maxsize=1)
def _locate_shfmt() -> str:
    """Return the ``shfmt`` binary for safecmd's bash parser.

    safecmd shells out to ``shfmt`` and looks it up on ``PATH``. ``shfmt-py``
    bundles the binary next to the interpreter (``<venv>/bin/shfmt``), but that
    dir isn't always on ``PATH`` — e.g. when the runtime is launched via
    ``.venv/bin/python`` directly, or from a packaged build — so a bare lookup
    raises "shfmt not found in PATH" and denies every read-only command (this
    bites subagents, which validate their shell calls read-only). Prefer
    ``PATH``, then fall back to the interpreter's bin dir.
    """
    found = shutil.which("shfmt")
    if found:
        return found
    candidate = _bundled_shfmt()
    if candidate is not None:
        return str(candidate)
    return "shfmt"  # let safecmd surface its own clear error if truly absent


@lru_cache(maxsize=1)
def _ensure_shfmt_on_path() -> None:
    """Make ``shfmt`` resolvable via bare ``shutil.which('shfmt')``.

    Passing an explicit ``shfmt=`` to ``parse_bash``/``extract_commands`` isn't
    enough: safecmd builds its operator tables by re-parsing sample commands
    with a *bare* ``parse_bash(...)`` (default ``shfmt='shfmt'``), so those
    internal calls still hit ``shutil.which('shfmt')``. ``shfmt-py`` bundles the
    binary in the interpreter's bin dir, which isn't on PATH when the runtime is
    launched via ``.venv/bin/python`` directly or from a packaged build. Append
    (not prepend) that dir so the lookup resolves without shadowing system tools
    for agent subprocesses. Idempotent.
    """
    if shutil.which("shfmt"):
        return
    candidate = _bundled_shfmt()
    if candidate is not None:
        os.environ["PATH"] = (
            os.environ.get("PATH", "") + os.pathsep + str(candidate.parent)
        )


def shell_parser_available() -> bool:
    """Whether the bash AST parser (safecmd + shfmt) can run at all.

    Lets a fail-closed caller say *why* it refused: a missing parser is a
    broken install the user must fix, not a command the model should rewrite.
    """
    try:
        _load_safecmd_extractor()
    except (OSError, ValueError, RuntimeError, ImportError, metadata.PackageNotFoundError):
        return False
    shfmt = _locate_shfmt()
    return bool(shutil.which(shfmt) or Path(shfmt).is_file())


def _load_safecmd_extractor() -> Extractor:
    module = _load_safecmd_bashxtract()
    extractor = getattr(module, "extract_commands", None)
    if not callable(extractor):
        raise RuntimeError("safecmd bash extractor is missing extract_commands")
    return extractor


def _validate_shell_ast(command: str) -> ExecuteValidationResult | None:
    module = _load_safecmd_bashxtract()
    parse_bash = getattr(module, "parse_bash", None)
    check_types = getattr(module, "check_types", None)
    if not callable(parse_bash) or not callable(check_types):
        raise RuntimeError("safecmd bash parser is incomplete")
    ast = parse_bash(command, shfmt=_locate_shfmt())
    check_types(ast)
    if _contains_node_type(ast, "FuncDecl"):
        return ExecuteValidationResult(
            False,
            "shell function definitions are not allowed in read-only execute",
        )
    return None


def _contains_node_type(node: Any, type_name: str) -> bool:
    if isinstance(node, dict):
        if node.get("Type") == type_name:
            return True
        return any(_contains_node_type(value, type_name) for value in node.values())
    if isinstance(node, list):
        return any(_contains_node_type(value, type_name) for value in node)
    return False


def _is_allowed_command(toks: list[str], specs: set[CommandSpec]) -> bool:
    return any(spec.matches(toks) for spec in specs)


def _matching_spec(toks: list[str], specs: set[CommandSpec]) -> CommandSpec | None:
    for spec in specs:
        if spec.matches(toks):
            return spec
    return None


def _disallowed_dest_arg(
    toks: list[str],
    specs: set[CommandSpec],
    dests: set[str],
) -> str | None:
    spec = _matching_spec(toks, specs)
    if spec is None:
        return None
    args = toks[len(spec.name) :]
    for pos in spec.dest_pos:
        try:
            dest = args[pos]
        except IndexError:
            return " ".join(toks)
        if not _is_allowed_dest(dest, dests):
            return dest
    return None


def _disallowed_workspace_path_arg(
    toks: list[str],
    workspace_root: str | None,
) -> str | None:
    if not toks:
        return None
    command = toks[0]
    if command not in _PATH_READER_COMMANDS:
        return None
    for operand in _path_operands(command, toks[1:]):
        reason = _workspace_path_violation(operand, workspace_root)
        if reason is not None:
            return reason
    return None


def _validate_cd(
    toks: list[str],
    workspace_root: str | None,
) -> str | None:
    """Validate a ``cd`` command's target stays inside the workspace.

    Only ``cd <dir>`` with a single literal in-workspace directory is allowed.
    Returns a rejection reason, or ``None`` when the ``cd`` is acceptable.
    """
    args = toks[1:]
    if len(args) != 1 or args[0].startswith("-"):
        return f"cd requires a single in-workspace directory: {' '.join(toks)}"
    return _workspace_path_violation(args[0], workspace_root)


def _path_operands(command: str, args: list[str]) -> list[str]:
    paths: list[str] = []
    positionals: list[str] = []
    pattern_seen = False
    path_flags = _PATH_VALUE_FLAGS_BY_COMMAND.get(command, frozenset())
    value_flags = _FLAGS_WITH_VALUES_BY_COMMAND.get(command, frozenset())
    pattern_flags = _PATTERN_VALUE_FLAGS_BY_COMMAND.get(command, frozenset())
    after_double_dash = False
    i = 0
    while i < len(args):
        tok = args[i]
        if tok == "--" and not after_double_dash:
            after_double_dash = True
            i += 1
            continue
        if not after_double_dash and tok.startswith("-") and tok not in _STDIO_SENTINELS:
            if command == "rg" and tok in _PATH_ONLY_FLAGS:
                pattern_seen = True
            flag, value = _split_option_value(tok)
            if flag in path_flags:
                if value is None and i + 1 < len(args):
                    i += 1
                    value = args[i]
                if value is not None:
                    paths.append(value)
                    if flag in pattern_flags:
                        pattern_seen = True
                i += 1
                continue
            if flag in value_flags:
                if value is None:
                    i += 1
                if flag in pattern_flags:
                    pattern_seen = True
                i += 1
                continue
            attached_flag, attached_value = _attached_short_option_value(
                tok, path_flags | value_flags
            )
            if attached_flag is not None:
                if attached_flag in path_flags:
                    paths.append(attached_value)
                if attached_flag in pattern_flags:
                    pattern_seen = True
                i += 1
                continue
            i += 1
            continue
        positionals.append(tok)
        i += 1

    if command in _PATTERN_FIRST_COMMANDS:
        for positional in positionals:
            if not pattern_seen:
                pattern_seen = True
                continue
            paths.append(positional)
    else:
        paths.extend(positionals)
    return paths


def _split_option_value(tok: str) -> tuple[str, str | None]:
    if tok.startswith("--") and "=" in tok:
        flag, value = tok.split("=", 1)
        return flag, value
    return tok, None


def _attached_short_option_value(
    tok: str,
    flags: frozenset[str],
) -> tuple[str | None, str]:
    if tok.startswith("--"):
        return None, ""
    short_flags = (f for f in flags if f.startswith("-") and not f.startswith("--"))
    for flag in sorted(short_flags, key=len, reverse=True):
        if tok.startswith(flag) and len(tok) > len(flag):
            return flag, tok[len(flag) :]
    return None, ""


def _workspace_path_violation(
    operand: str,
    workspace_root: str | None,
) -> str | None:
    if not operand or operand in _STDIO_SENTINELS:
        return None
    if operand.startswith("~"):
        return f"path is not workspace-relative: {operand}"
    if "$" in operand:
        return f"path uses environment expansion: {operand}"
    if workspace_root is None:
        return f"path requires a workspace root for auto-approval: {operand}"
    candidate = operand if os.path.isabs(operand) else os.path.join(workspace_root, operand)
    candidate = os.path.abspath(os.path.normpath(candidate))
    try:
        common = os.path.commonpath([workspace_root, candidate])
    except ValueError:
        return f"path is outside the workspace: {operand}"
    if common != workspace_root:
        return f"path is outside the workspace: {operand}"
    return None


def _normalize_dest(dest: str) -> str:
    dest = os.path.expanduser(dest)
    dest = os.path.expandvars(dest)
    return os.path.normpath(os.path.abspath(dest))


def _is_allowed_dest(dest: str, dests: set[str]) -> bool:
    abs_dest = _normalize_dest(dest)
    for pattern in dests:
        abs_pattern = _normalize_dest(pattern)
        if abs_dest == abs_pattern or abs_dest.startswith(
            abs_pattern.rstrip("/") + "/"
        ):
            return True
    return False


def _load_operation_from_file(path: Path | None) -> ExecutePolicyOperation | None:
    if path is None or not path.is_file():
        return None
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(raw, dict):
        return None
    policy_raw = raw.get("execute_policy")
    merged: dict[str, Any] = {}
    if isinstance(policy_raw, dict):
        merged.update(policy_raw)
    for key in _POLICY_KEYS:
        if key in raw:
            merged[key] = raw[key]
    if not merged:
        return None
    return ExecutePolicyOperation.from_mapping(merged)
