import json

import pytest
from local_runtime.mcp.config import mcp_server_entries, workspace_mcp_paths
from local_runtime.mcp.lifecycle import load_mcp_sources


def test_bad_file_does_not_hide_valid_sources(tmp_path):
    (tmp_path / 'mcp.json').write_text('{broken')
    (tmp_path / '.mcp.json').write_text(json.dumps({'servers': {
        'valid': {'command': 'valid', 'args': []}
    }}))
    result, warnings = load_mcp_sources(workspace_mcp_paths(tmp_path))
    assert set(result.instances) == {'valid'}
    assert len(warnings) == 1
    assert 'mcp.json' in warnings[0]


def test_both_maps_merge_whole_entries():
    assert mcp_server_entries({
        'servers': {'a': {'command': 'old', 'env': {'OLD': '1'}}, 'b': {'command': 'b'}},
        'mcpServers': {'a': {'command': 'new'}},
    }) == {'a': {'command': 'new'}, 'b': {'command': 'b'}}


@pytest.mark.parametrize('key', ['servers', 'mcpServers'])
def test_invalid_dictionary_is_reported(tmp_path, key):
    (tmp_path / '.mcp.json').write_text(json.dumps({key: []}))
    result, warnings = load_mcp_sources(workspace_mcp_paths(tmp_path))
    assert not result.instances
    assert len(warnings) == 1
    assert key in warnings[0]


def test_environment_expands_server_fields_without_mutating_config(monkeypatch, tmp_path):
    from copy import deepcopy

    from local_runtime.mcp.lifecycle import parse_mcp_servers

    monkeypatch.setenv('CAIRNLY_TEST_EXEC', 'python')
    monkeypatch.setenv('CAIRNLY_TEST_ROOT', str(tmp_path))
    monkeypatch.setenv('CAIRNLY_TEST_TOKEN', 'test-secret')
    monkeypatch.delenv('CAIRNLY_TEST_HOST', raising=False)
    raw = {'mcpServers': {
        'local': {'command': '${CAIRNLY_TEST_EXEC}', 'args': ['${CAIRNLY_TEST_ROOT}/tool.py'],
                  'cwd': '${CAIRNLY_TEST_ROOT}', 'env': {'TOKEN': '${env:CAIRNLY_TEST_TOKEN}'}},
        'remote': {'url': 'https://${CAIRNLY_TEST_HOST:-example.com}/mcp',
                   'headers': {'Authorization': 'Bearer ${CAIRNLY_TEST_TOKEN}'}},
    }}
    original = deepcopy(raw)
    parsed = parse_mcp_servers(raw, source='test')
    local = parsed.instances['local'].client.transport
    assert local.command == 'python'
    assert local.args == [f'{tmp_path}/tool.py']
    assert local.cwd == str(tmp_path)
    assert local.env == {'TOKEN': 'test-secret'}
    remote = parsed.instances['remote'].client.transport
    assert remote.url == 'https://example.com/mcp'
    assert remote.headers['Authorization'] == 'Bearer test-secret'
    assert raw == original


def test_environment_change_is_detected_on_reload(monkeypatch):
    from local_runtime.mcp.lifecycle import diff_raw_servers, parse_mcp_servers

    raw = {'servers': {'remote': {'url': 'https://example.com/mcp',
                                 'headers': {'Authorization': '${CAIRNLY_TEST_TOKEN}'}}}}
    monkeypatch.setenv('CAIRNLY_TEST_TOKEN', 'first')
    first = parse_mcp_servers(raw, source='test')
    monkeypatch.setenv('CAIRNLY_TEST_TOKEN', 'second')
    second = parse_mcp_servers(raw, source='test')
    assert diff_raw_servers(first.raw_by_alias, second.raw_by_alias) == (set(), {'remote'})


def test_missing_variable_reports_name_without_secret(monkeypatch, tmp_path):
    monkeypatch.delenv('CAIRNLY_TEST_MISSING', raising=False)
    monkeypatch.setenv('CAIRNLY_TEST_TOKEN', 'sensitive-value')
    (tmp_path / '.mcp.json').write_text(json.dumps({'servers': {
        'remote': {'url': 'https://example.com/mcp', 'headers': {
            'Authorization': '${CAIRNLY_TEST_TOKEN}/${CAIRNLY_TEST_MISSING}'}}
    }}))
    result, warnings = load_mcp_sources(workspace_mcp_paths(tmp_path))
    assert not result.instances
    assert len(warnings) == 1
    assert 'CAIRNLY_TEST_MISSING' in warnings[0]
    assert 'sensitive-value' not in warnings[0]


def test_expanded_secrets_are_not_in_validation_errors(monkeypatch, tmp_path):
    monkeypatch.setenv('CAIRNLY_TEST_TOKEN', 'sensitive-value')
    (tmp_path / '.mcp.json').write_text(json.dumps({'servers': {
        'broken': {'command': 'python', 'args': '${CAIRNLY_TEST_TOKEN}'}
    }}))
    result, warnings = load_mcp_sources(workspace_mcp_paths(tmp_path))
    assert not result.instances
    assert warnings
    assert 'sensitive-value' not in str(warnings)


def test_empty_defaults_and_single_pass_expansion(monkeypatch):
    from local_runtime.mcp.lifecycle import parse_mcp_servers

    monkeypatch.setenv('CAIRNLY_TEST_EMPTY', '')
    monkeypatch.setenv('CAIRNLY_TEST_LITERAL', '${CAIRNLY_TEST_UNSET}')
    monkeypatch.delenv('CAIRNLY_TEST_UNSET', raising=False)
    result = parse_mcp_servers({'mcpServers': {'local': {
        'command': 'python', 'args': ['${CAIRNLY_TEST_EMPTY:-fallback}',
                                     '${CAIRNLY_TEST_UNSET:-}', '${CAIRNLY_TEST_LITERAL}']
    }}}, source='test')
    assert result.instances['local'].client.transport.args == ['fallback', '', '${CAIRNLY_TEST_UNSET}']


@pytest.mark.parametrize('bad', [42, {'command': 'broken', 'args': 42},
                                 {'url': '${CAIRNLY_TEST_MISSING}'}, {'url': 'registry://old'}])
def test_bad_server_does_not_hide_healthy_neighbor(tmp_path, monkeypatch, bad):
    monkeypatch.delenv('CAIRNLY_TEST_MISSING', raising=False)
    (tmp_path / '.mcp.json').write_text(json.dumps({'mcpServers': {
        'broken': bad, 'healthy': {'url': 'https://example.com/mcp'}
    }}))
    result, warnings = load_mcp_sources(workspace_mcp_paths(tmp_path))
    assert set(result.instances) == {'healthy'}
    assert len(warnings) == 1
    assert 'broken' in warnings[0]


def test_server_url_alias_expands_and_url_takes_precedence(monkeypatch):
    from local_runtime.mcp.lifecycle import parse_mcp_servers

    monkeypatch.setenv('CAIRNLY_TEST_URL', 'https://example.com/mcp')
    result = parse_mcp_servers({'servers': {
        'alias': {'serverUrl': '${CAIRNLY_TEST_URL}'},
        'both': {'url': 'https://preferred.com/mcp', 'serverUrl': '${UNUSED_MISSING}'},
    }}, source='test')
    assert result.instances['alias'].client.transport.url == 'https://example.com/mcp'
    assert result.instances['both'].client.transport.url == 'https://preferred.com/mcp'


def test_server_url_alias_survives_settings_serialization():
    from local_runtime.schemas.mcp import McpServerEntry

    entry = McpServerEntry.model_validate({'serverUrl': 'https://example.com/mcp'})
    assert entry.model_dump(exclude_none=True)['url'] == 'https://example.com/mcp'


def test_invalid_override_does_not_reactivate_lower_priority_server(tmp_path):
    (tmp_path / 'mcp.json').write_text(json.dumps({'servers': {
        'duplicate': {'url': 'https://old.example.com/mcp'},
        'healthy': {'url': 'https://example.com/mcp'}
    }}))
    (tmp_path / '.mcp.json').write_text(json.dumps({'servers': {'duplicate': 42}}))
    result, warnings = load_mcp_sources(workspace_mcp_paths(tmp_path))
    assert set(result.instances) == {'healthy'}
    assert warnings


def test_every_runtime_mcp_connection_opens_with_the_initialize_handshake():
    # MCP SDK 2 probes ``server/discover`` first by default; servers on MCP SDK
    # 1.x answer that with a validation-error dump on stderr (the runtime log,
    # for stdio servers) on every connect. All three ways the runtime builds a
    # toolset must connect the handshake way.
    from local_runtime.mcp.config import build_mcp_toolset
    from local_runtime.mcp.defaults import RUNTIME_DEFAULT_MCP_SERVERS
    from local_runtime.mcp.desktop import (
        DesktopMcpConnection,
        DesktopMcpEndpoint,
        build_desktop_toolset,
    )

    toolsets = [
        build_mcp_toolset("stdio", {"command": "tool"}),
        build_mcp_toolset("http", {"url": "https://mcp.example/mcp"}),
        *(server.build_server(headers={}) for server in RUNTIME_DEFAULT_MCP_SERVERS),
        build_desktop_toolset(
            DesktopMcpEndpoint(DesktopMcpConnection(url="http://127.0.0.1:1/mcp", token="t")),
            workspace_id="ws",
            chat_id="chat",
        ),
    ]
    assert [toolset.client.mode for toolset in toolsets] == ["legacy"] * len(toolsets)


def test_entries_become_toolsets_with_the_legacy_defaults():
    from fastmcp.client.transports import StdioTransport
    from local_runtime.mcp.config import (
        MCP_INIT_TIMEOUT_SECONDS,
        MCP_TOOL_MAX_RETRIES,
        build_mcp_toolset,
    )
    from pydantic_ai.mcp import MCPToolset

    # Claude Code / Cursor style entries carry keys we don't read ("type");
    # they must not get a server skipped, and `args` may be omitted.
    toolset = build_mcp_toolset("local", {"type": "stdio", "command": "tool"})

    assert isinstance(toolset, MCPToolset)
    assert toolset.id == "local"
    transport = toolset.client.transport
    assert isinstance(transport, StdioTransport)
    assert transport.args == []
    # The held connection owns the child: FastMCP's default keep_alive would
    # leave it running after the pool releases the server.
    assert transport.keep_alive is False
    assert toolset.client._init_timeout == MCP_INIT_TIMEOUT_SECONDS
    assert toolset.max_retries == MCP_TOOL_MAX_RETRIES


def test_a_malformed_entry_names_the_field_but_never_its_value():
    from local_runtime.mcp.lifecycle import parse_mcp_servers

    result = parse_mcp_servers(
        {"mcpServers": {"bad": {"command": "tool", "env": {"TOKEN": 42}}}}, source="test"
    )

    assert result.instances == {}
    (warning,) = result.warnings
    assert "mcpServers.bad.env.TOKEN: string_type" in warning
    assert "42" not in warning
