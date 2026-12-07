"""Local runtime daemon entry points."""

from __future__ import annotations

from local_runtime.cli import main


def _entry() -> None:
    """Production entry point for ``[project.scripts]``."""
    main()


def _entry_dev() -> None:
    """Development entry point — sets PSH_VARIANT_FILE before starting."""
    import os
    from pathlib import Path

    # Point at the dev variant manifest in the repo
    variant_file = Path(__file__).resolve().parents[3] / "config" / "variant.dev.json"
    if variant_file.exists():
        os.environ.setdefault("PSH_VARIANT_FILE", str(variant_file))
    main()


if __name__ == "__main__":
    main()
