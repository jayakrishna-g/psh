"""Manifest-backed Scratchpad capability."""

from local_runtime.harness.capabilities.scratchpad.capability import (
    ScratchpadCapability,
    strip_scratchpad_instructions,
)

__all__ = ["ScratchpadCapability", "strip_scratchpad_instructions"]
