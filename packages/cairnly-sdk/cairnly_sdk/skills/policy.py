"""File-type rules for skills: which files a skill may ship.

These lists are the only copy in code.

Marketplace applies them to new revisions: shown at import, enforced at
approval. Banned types are a hard block; a script outside ./scripts/, or a
SKILL.md below the skill's root (usually a misnamed file), can be approved
with a note saying why; unknown types are only flagged.
Already-approved revisions are not re-judged.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass

from cairnly_sdk.skills.archive import LICENSE_FILE_RE

# Never allowed, matched case-insensitively against the end of the file name.
BANNED_SUFFIXES: tuple[str, ...] = (
    # Executables and libraries
    ".exe", ".dll", ".so", ".elf", ".bin", ".bat", ".cmd", ".com", ".msi",
    # PowerShell: the policy lists ".pws/h"; these are PowerShell's real
    # script, module and manifest extensions.
    ".ps1", ".psm1", ".psd1",
    # Server pages and Windows script hosts
    ".jsp", ".asp", ".php", ".ashx", ".vbs", ".hta", ".wsf",
    # System configuration
    ".zshrc", ".sudoers", ".reg",
    # Office files with macros
    ".docm", ".xlsm", ".pptm",
    # Archives other than .zip, and disk images
    ".tar.gz", ".tar.bz2", ".tar.xz", ".tgz", ".tar", ".gz", ".bz2", ".xz", ".zst", ".7z", ".rar", ".iso", ".img",
    # Logs, keys, certificates and environment files
    ".log", ".key", ".pem", ".crt", ".env",
)
# Belong under the skill's top-level scripts/ folder (and are reviewed by hand);
# elsewhere an approver must explain in a note.
SCRIPT_SUFFIXES: tuple[str, ...] = (".py", ".js", ".ts", ".sh", ".bash", ".sql")
# Documents, data and static images.
ALLOWED_SUFFIXES: tuple[str, ...] = (
    ".md", ".yaml", ".yml", ".json", ".txt", ".csv",
    ".png", ".jpg", ".jpeg", ".gif", ".svg", ".pdf",
)
SCRIPTS_FOLDER = "scripts/"
# Environment files (.env, .env.local, .env.production, ...) are banned; these
# templates hold no secrets by convention and are allowed.
ENV_TEMPLATES = frozenset({".env.example", ".env.sample", ".env.template"})


@dataclass(frozen=True)
class FilePolicyProblem:
    path: str
    # banned_file_type | script_outside_scripts | nested_skill_md | unknown_file_type
    code: str
    message: str
    # banned_file_type: approval is refused, no override.
    blocking: bool
    # script_outside_scripts, nested_skill_md: approval needs a note saying why.
    needs_note: bool = False


def file_policy_problems(paths: Iterable[str]) -> list[FilePolicyProblem]:
    """Every problem with these skill-relative paths, in path order."""
    problems: list[FilePolicyProblem] = []
    for path in sorted(paths):
        # A name like ".env" is all suffix: endswith matches it as well.
        name = path.rsplit("/", 1)[-1].lower()
        banned = next((suffix for suffix in BANNED_SUFFIXES if name.endswith(suffix)), None)
        if banned is None and name.startswith(".env") and name not in ENV_TEMPLATES:
            banned = ".env"
        if banned is not None:
            problems.append(
                FilePolicyProblem(path, "banned_file_type", f"{path}: {banned} files aren't allowed in skills", True)
            )
        elif name == "skill.md" and "/" in path:
            # The agent reads only the root SKILL.md; another one is almost
            # always a script or reference saved under the wrong name.
            problems.append(
                FilePolicyProblem(
                    path,
                    "nested_skill_md",
                    f"{path}: SKILL.md belongs only at the skill's root; this one is probably a misnamed file",
                    False,
                    True,
                )
            )
        elif name.endswith(SCRIPT_SUFFIXES):
            if not path.startswith(SCRIPTS_FOLDER):
                problems.append(
                    FilePolicyProblem(
                        path, "script_outside_scripts", f"{path}: scripts must live in ./scripts/", False, True
                    )
                )
        elif not name.endswith(ALLOWED_SUFFIXES) and not LICENSE_FILE_RE.match(name):
            problems.append(
                FilePolicyProblem(path, "unknown_file_type", f"{path}: file type not in the policy's allowed list", False)
            )
    return problems


def policy_problems(paths: Iterable[str]) -> list[str]:
    """The hard (banned-type) problems, as messages: approval is refused while any remain."""
    return [problem.message for problem in file_policy_problems(paths) if problem.blocking]


def note_required_problems(paths: Iterable[str]) -> list[FilePolicyProblem]:
    """Problems an approver may override with a note (scripts outside ./scripts/, nested SKILL.md)."""
    return [problem for problem in file_policy_problems(paths) if problem.needs_note]
