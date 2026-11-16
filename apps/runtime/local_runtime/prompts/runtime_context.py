"""Shared XML envelope for runtime-owned model context.

This only serializes context. Authorization, durability, and UI visibility stay
with the owning runtime domain; XML tags must never stand in for that metadata.
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from copy import deepcopy
from xml.etree import ElementTree as ET

_INVALID_XML_CHARACTER = re.compile("[^\x09\x0a\x0d\x20-\ud7ff\ue000-\ufffd\U00010000-\U0010ffff]")


def _xml_text(value: str) -> str:
    # Retain the stored source verbatim; make XML-incompatible control characters
    # visible only in this model projection, just as JSON string escaping does.
    return _INVALID_XML_CHARACTER.sub(lambda match: f"\\u{ord(match[0]):04x}", value)


def render_runtime_context(kind: str, content: Sequence[ET.Element]) -> str:
    """Escape data and render a versioned envelope without mutating the input."""

    root = ET.Element("runtime_context", {"kind": kind, "version": "1"})
    root.extend(deepcopy(list(content)))
    for element in root.iter():
        if element.text is not None:
            element.text = _xml_text(element.text)
        if element.tail is not None:
            element.tail = _xml_text(element.tail)
        element.attrib = {key: _xml_text(value) for key, value in element.attrib.items()}
    ET.indent(root, space="  ")
    # XML parsers normalize literal CRs, so preserve them as character references.
    return ET.tostring(root, encoding="unicode").replace("\r", "&#13;")
