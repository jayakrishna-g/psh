"""One small JSON preferences file in the Runtime's data directory."""

from __future__ import annotations

import os
import stat
import tempfile
from pathlib import Path

from pydantic import BaseModel

from local_runtime.persistence.files.atomic import atomic_replace

_MAX_BYTES = 65536


class PreferencesFile[PreferencesT: BaseModel]:
    """Reads and atomically writes one preferences model as JSON.

    A missing file reads as the model's defaults. Anything that is not a
    small regular file (a symlink, a junction, a directory) is refused rather
    than followed, and a file that does not validate raises ``ValueError``;
    callers that must keep working decide their own fallback.
    """

    def __init__(self, path: Path, model: type[PreferencesT]) -> None:
        self.path = path
        self._model = model

    def _check_file(self) -> None:
        try:
            info = self.path.lstat()
        except FileNotFoundError:
            return
        if (
            not stat.S_ISREG(info.st_mode)
            or self.path.is_symlink()
            or bool(getattr(self.path, "is_junction", lambda: False)())
            or info.st_size > _MAX_BYTES
        ):
            raise ValueError(f"Invalid preferences file: {self.path.name}")

    def read(self) -> PreferencesT:
        self._check_file()
        try:
            return self._model.model_validate_json(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return self._model()

    def write(self, preferences: PreferencesT) -> PreferencesT:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._check_file()
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=self.path.parent,
                prefix=f".{self.path.stem}-",
                delete=False,
            ) as stream:
                temporary = Path(stream.name)
                stream.write(preferences.model_dump_json() + "\n")
                stream.flush()
                os.fsync(stream.fileno())
            atomic_replace(temporary, self.path)
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)
        return preferences
