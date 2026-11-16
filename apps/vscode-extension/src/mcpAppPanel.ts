export type McpAppPanelHtmlInput = {
  cspSource: string;
  nonce: string;
  resourceUri: string;
  serverAlias: string;
  resourceHtml?: string | null;
  error?: string | null;
  loading?: boolean;
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function iframeSrcdoc(value: string): string {
  return escapeHtml(value);
}

function statusBody(input: McpAppPanelHtmlInput): string {
  if (input.resourceHtml) {
    return `
      <iframe
        title="MCP App"
        sandbox="allow-forms allow-modals allow-pointer-lock allow-popups allow-scripts"
        srcdoc="${iframeSrcdoc(input.resourceHtml)}"
      ></iframe>
    `;
  }
  if (input.loading) {
    return '<div class="empty">Loading MCP App resource...</div>';
  }
  if (input.error) {
    return `
      <div class="empty">
        <p class="title">MCP App resource could not be rendered.</p>
        <p>${escapeHtml(input.error)}</p>
      </div>
    `;
  }
  return `
    <div class="empty">
      <p class="title">MCP App resource attached.</p>
      <p>This runtime did not return renderable HTML for the resource.</p>
    </div>
  `;
}

export function buildMcpAppPanelHtml(input: McpAppPanelHtmlInput): string {
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; img-src ${input.cspSource} https: data:; style-src ${input.cspSource} 'unsafe-inline'; script-src 'nonce-${input.nonce}'; frame-src ${input.cspSource} data: blob:;"
    />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>MCP App</title>
    <style>
      :root {
        color-scheme: light dark;
      }
      body {
        margin: 0;
        height: 100vh;
        display: grid;
        grid-template-rows: auto 1fr;
        background: var(--vscode-editor-background);
        color: var(--vscode-editor-foreground);
        font: var(--vscode-font-size) var(--vscode-font-family);
      }
      header {
        display: grid;
        gap: 4px;
        padding: 10px 12px;
        border-bottom: 1px solid var(--vscode-panel-border);
        background: var(--vscode-sideBar-background);
      }
      .eyebrow {
        margin: 0;
        color: var(--vscode-descriptionForeground);
        font-size: 11px;
        text-transform: uppercase;
        letter-spacing: 0.04em;
      }
      h1 {
        margin: 0;
        font-size: 14px;
        font-weight: 600;
      }
      code {
        color: var(--vscode-textLink-foreground);
        word-break: break-all;
      }
      main {
        min-height: 0;
        display: grid;
      }
      iframe {
        width: 100%;
        height: 100%;
        border: 0;
        background: white;
      }
      .empty {
        align-self: center;
        justify-self: center;
        max-width: 560px;
        padding: 24px;
        color: var(--vscode-descriptionForeground);
        text-align: center;
        line-height: 1.45;
      }
      .title {
        margin: 0 0 8px;
        color: var(--vscode-editor-foreground);
        font-weight: 600;
      }
    </style>
  </head>
  <body>
    <header>
      <p class="eyebrow">MCP App</p>
      <h1>${escapeHtml(input.serverAlias)}</h1>
      <code>${escapeHtml(input.resourceUri)}</code>
    </header>
    <main>${statusBody(input)}</main>
  </body>
</html>`;
}
