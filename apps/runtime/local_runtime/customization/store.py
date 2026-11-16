"""Atomic persistence for user-level customization settings."""

from __future__ import annotations

import os
import stat
import tempfile
from pathlib import Path

import structlog
from pydantic import ValidationError

from local_runtime.persistence.files.atomic import atomic_replace
from local_runtime.schemas.customization import CustomizationSettings

CUSTOMIZATION_FILE_NAME = "customization.json"
_MAX_CUSTOMIZATION_FILE_BYTES = 64 * 1024

logger = structlog.get_logger(__name__)


class CustomizationStoreError(ValueError):
    """The customization file could not be read or safely replaced."""


class CustomizationStore:
    """Store one user's customization beneath an authorized runtime data root."""

    def __init__(self, data_root: Path) -> None:
        self.data_root = data_root
        self.path = data_root / CUSTOMIZATION_FILE_NAME

    def read(self) -> CustomizationSettings:
        info = self._file_info(missing_ok=True)
        if info is None:
            return CustomizationSettings()
        if info.st_size > _MAX_CUSTOMIZATION_FILE_BYTES:
            raise CustomizationStoreError("Customization settings file is too large")
        try:
            return CustomizationSettings.model_validate_json(self.path.read_text(encoding="utf-8"))
        except (OSError, ValidationError, ValueError) as exc:
            raise CustomizationStoreError("Customization settings file is invalid") from exc

    def write(self, settings: CustomizationSettings) -> CustomizationSettings:
        self.data_root.mkdir(parents=True, exist_ok=True)
        self._file_info(missing_ok=True)
        payload = f"{settings.model_dump_json(indent=2)}\n"

        transaction: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=self.data_root,
                prefix=f".{CUSTOMIZATION_FILE_NAME}.",
                suffix=".tmp",
                delete=False,
            ) as stream:
                transaction = Path(stream.name)
                stream.write(payload)
                stream.flush()
                os.fsync(stream.fileno())
            atomic_replace(transaction, self.path)
            transaction = None
        except OSError as exc:
            raise CustomizationStoreError("Customization settings could not be saved") from exc
        finally:
            if transaction is not None:
                transaction.unlink(missing_ok=True)
        return settings

    def _file_info(self, *, missing_ok: bool) -> os.stat_result | None:
        try:
            info = self.path.lstat()
        except FileNotFoundError:
            if missing_ok:
                return None
            raise
        if stat.S_ISLNK(info.st_mode) or bool(getattr(self.path, "is_junction", lambda: False)()):
            raise CustomizationStoreError("Customization settings must be a regular file")
        if not stat.S_ISREG(info.st_mode):
            raise CustomizationStoreError("Customization settings must be a regular file")
        return info


def load_customization_for_agent(data_root: Path) -> CustomizationSettings:
    """Read current preferences without allowing optional state to break a chat."""

    try:
        return CustomizationStore(data_root).read()
    except Exception as exc:
        # This path runs before every model turn. Never log the file contents or
        # custom instructions, and never make malformed optional state fatal.
        logger.warning(
            "agent_customization_unavailable",
            error_type=type(exc).__name__,
        )
        return CustomizationSettings()


__all__ = [
    "CUSTOMIZATION_FILE_NAME",
    "CustomizationStore",
    "CustomizationStoreError",
    "load_customization_for_agent",
]
