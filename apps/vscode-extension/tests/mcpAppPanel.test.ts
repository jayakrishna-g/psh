import test from 'node:test';
import assert from 'node:assert/strict';

import { buildMcpAppPanelHtml } from '../src/mcpAppPanel.js';

test('buildMcpAppPanelHtml renders fetched MCP app HTML in a sandboxed frame', () => {
  const html = buildMcpAppPanelHtml({
    cspSource: 'vscode-resource:',
    nonce: 'nonce123',
    resourceUri: 'ui://diagram/editor',
    serverAlias: 'diagram',
    resourceHtml: '<main><script>window.ok = true</script>diagram</main>',
  });

  assert.match(html, /<iframe/);
  assert.match(html, /sandbox="allow-forms allow-modals allow-pointer-lock allow-popups allow-scripts"/);
  assert.match(html, /ui:\/\/diagram\/editor/);
  assert.match(html, /&lt;main&gt;&lt;script&gt;window\.ok = true&lt;\/script&gt;diagram&lt;\/main&gt;/);
});

test('buildMcpAppPanelHtml renders a persistent fallback when resource loading fails', () => {
  const html = buildMcpAppPanelHtml({
    cspSource: 'vscode-resource:',
    nonce: 'nonce123',
    resourceUri: 'ui://diagram/editor',
    serverAlias: 'diagram',
    error: 'HTTP 404',
  });

  assert.match(html, /MCP App resource could not be rendered/);
  assert.match(html, /HTTP 404/);
  assert.doesNotMatch(html, /<iframe/);
});
