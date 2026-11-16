"""Runtime XML is a presentation envelope, not an authority or UI filter."""

from xml.etree import ElementTree as ET

from local_runtime.prompts.runtime_context import render_runtime_context


def test_runtime_context_escapes_text_and_attributes_without_changing_input() -> None:
    comment = ET.Element("user_comment", {"name": 'a" <b> & c'})
    comment.text = 'Use <info> as text & keep "quotes".\r\n中文 🦜'

    rendered = render_runtime_context("scratchpad", [comment])
    root = ET.fromstring(rendered)

    assert root.tag == "runtime_context"
    assert root.attrib == {"kind": "scratchpad", "version": "1"}
    assert root.findtext("user_comment") == comment.text
    assert root.find("user_comment").attrib == comment.attrib
    assert root.find(".//info") is None
    assert comment.tail is None


def test_runtime_context_renders_invalid_xml_characters_as_visible_escapes() -> None:
    comment = ET.Element("user_comment")
    comment.text = "control\x01value\ud800"

    root = ET.fromstring(render_runtime_context("scratchpad", [comment]))

    assert root.findtext("user_comment") == r"control\u0001value\ud800"


def test_envelope_can_represent_a_future_lifecycle_notice() -> None:
    info = ET.Element("info", {"event": "turn_stopped"})
    info.text = "The user stopped the previous turn."

    root = ET.fromstring(render_runtime_context("lifecycle", [info]))

    assert root.attrib["kind"] == "lifecycle"
    assert root.findtext("info") == info.text
    assert root.find("info").attrib == {"event": "turn_stopped"}
