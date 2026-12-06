"""Tests for MCP-App detection in the client event translator.

These tests cover the pure helper ``_extract_mcp_app_info`` so we can verify
every spec-compliant input shape produces the expected wire-event
``mcp_app`` payload without spinning up a full PydanticAI stream.
"""

from __future__ import annotations

import json

import pytest

from cairnly_sdk.client.event_translator import _extract_mcp_app_info


class TestExtractMcpAppInfo:
    """Unit matrix for the detection helper."""

    def test_dict_with_artifact_meta_marker_extracts_both_fields(self) -> None:
        payload = {
            "doc_id": "rtd_abc",
            "__artifact_meta__": {
                "mcpApp": {
                    "resourceUri": "ui://rich-text-doc/editor",
                    "serverAlias": "rich-text-doc",
                }
            },
        }
        assert _extract_mcp_app_info(payload) == {
            "resourceUri": "ui://rich-text-doc/editor",
            "serverId": "rich-text-doc",
        }

    def test_dict_with_spec_meta_ui_only_extracts_uri_but_leaves_server_blank(self) -> None:
        payload = {"_meta": {"ui": {"resourceUri": "ui://foo/bar"}}}
        assert _extract_mcp_app_info(payload) == {
            "resourceUri": "ui://foo/bar",
            "serverId": "",
        }

    def test_artifact_marker_wins_when_both_present(self) -> None:
        payload = {
            "__artifact_meta__": {
                "mcpApp": {
                    "resourceUri": "ui://alpha/v",
                    "serverAlias": "alpha",
                }
            },
            "_meta": {"ui": {"resourceUri": "ui://beta/v"}},
        }
        result = _extract_mcp_app_info(payload)
        assert result == {"resourceUri": "ui://alpha/v", "serverId": "alpha"}

    def test_stringified_json_payload_is_parsed(self) -> None:
        raw = json.dumps(
            {
                "doc_id": "x",
                "__artifact_meta__": {
                    "mcpApp": {
                        "resourceUri": "ui://s/v",
                        "serverAlias": "s",
                    }
                },
            }
        )
        assert _extract_mcp_app_info(raw) == {"resourceUri": "ui://s/v", "serverId": "s"}

    def test_list_of_content_parts_with_embedded_ui_resource(self) -> None:
        payload = [
            {"type": "text", "text": "irrelevant"},
            {
                "type": "resource",
                "resource": {
                    "uri": "ui://rtd/editor",
                    "mimeType": "text/html;profile=mcp-app",
                    "text": "<html/>",
                },
            },
        ]
        assert _extract_mcp_app_info(payload) == {
            "resourceUri": "ui://rtd/editor",
            "serverId": "",
        }

    @pytest.mark.parametrize(
        "content",
        [
            None,
            "",
            "plain string no json",
            {"some": "payload"},
            {"_meta": {"other": {"resourceUri": "ui://x/y"}}},  # wrong nested key
            {"_meta": {"ui": {"resourceUri": "http://not-a-ui-uri/x"}}},  # wrong scheme
            [{"type": "text", "text": "only text"}],
            [{"type": "resource", "resource": {"uri": "file:///etc/x"}}],  # not ui://
        ],
    )
    def test_non_mcp_app_payloads_return_none(self, content: object) -> None:
        assert _extract_mcp_app_info(content) is None

    def test_invalid_json_string_is_ignored(self) -> None:
        assert _extract_mcp_app_info("{ not valid json") is None

    def test_bad_meta_types_are_ignored(self) -> None:
        # meta is a string instead of dict
        assert _extract_mcp_app_info({"__artifact_meta__": "oops"}) is None
        # mcpApp present but resourceUri wrong type
        assert (
            _extract_mcp_app_info(
                {"__artifact_meta__": {"mcpApp": {"resourceUri": 42}}}
            )
            is None
        )
