import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';

import type {
  CatalogMcpItem,
  CatalogSkillItem,
} from '../src/renderer/src/features/marketplace/lib/catalog.ts';
import {
  installMarketplaceTarget,
  resolveMcpInstallEntry,
  type InstallMutationMessages,
} from '../src/renderer/src/features/marketplace/lib/install-target.ts';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const messages: InstallMutationMessages = {
  runtimeNotConnected: 'runtime not connected',
  noActiveWorkspace: 'workspace missing',
  missingInstallReference: 'install reference missing',
  runtimeManagedMcpServer: 'runtime managed',
  mcpConfigurationRequired: 'configuration required',
};

const skill: CatalogSkillItem = {
  kind: 'skill',
  id: 'aif/acme/review',
  source: 'aif',
  item_id: 'aif/acme/review',
  display_name: 'Review',
  description: 'Review code',
  tags: [],
  is_official: true,
  installable: true,
};

const mcpServer: CatalogMcpItem = {
  kind: 'mcp-server',
  id: 'remote-tools',
  name: 'Remote tools',
  display_name: 'Remote tools',
  command: 'remote-tools',
  args: ['serve'],
  env: { MODE: 'ssh' },
};

type CapturedRequest = {
  url: URL;
  method: string;
  body: unknown;
};

function captureRequests(): CapturedRequest[] {
  const requests: CapturedRequest[] = [];
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const bodyText = await request.clone().text();
    requests.push({
      url: new URL(request.url),
      method: request.method,
      body: bodyText ? JSON.parse(bodyText) : null,
    });
    return new Response('{}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return requests;
}

test('workspace skill installs are sent to the selected SSH runtime', async () => {
  const requests = captureRequests();

  await installMarketplaceTarget({
    runtimeUrl: 'http://127.0.0.1:61234',
    workspaceId: 'ssh-workspace',
    workspaceRoot: '/srv/projects/remote repo',
    messages,
    target: { kind: 'skill', item: skill },
    destination: 'workspace',
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.origin, 'http://127.0.0.1:61234');
  assert.equal(requests[0].url.pathname, '/api/skills/install');
  assert.equal(requests[0].method, 'POST');
  assert.deepEqual(requests[0].body, {
    source: 'aif',
    item_id: 'aif/acme/review',
    display_name: 'review',
    target: 'workspace',
    workspace_id: 'ssh-workspace',
    workspace_root: '/srv/projects/remote repo',
  });
});

test('workspace and global MCP installs stay on the selected SSH runtime', async () => {
  const requests = captureRequests();
  const common = {
    runtimeUrl: 'http://127.0.0.1:61235',
    workspaceId: 'ssh-workspace',
    workspaceRoot: '/srv/projects/remote repo',
    messages,
    target: { kind: 'mcp-server' as const, item: mcpServer },
  };

  await installMarketplaceTarget({ ...common, destination: 'workspace' });
  await installMarketplaceTarget({ ...common, destination: 'global' });

  assert.equal(requests.length, 2);
  assert.equal(requests[0].url.origin, 'http://127.0.0.1:61235');
  assert.equal(requests[0].url.pathname, '/api/mcp/config/servers');
  assert.equal(requests[0].url.searchParams.get('workspace_root'), '/srv/projects/remote repo');
  assert.deepEqual(requests[0].body, {
    alias: 'remote-tools',
    entry: {
      command: 'remote-tools',
      args: ['serve'],
      env: { MODE: 'ssh' },
    },
  });
  assert.equal(requests[1].url.origin, 'http://127.0.0.1:61235');
  assert.equal(requests[1].url.pathname, '/api/mcp/config/global/servers');
});

test('Official MCP Registry package recipes resolve user configuration without a shell', async () => {
  const item: CatalogMcpItem = {
    kind: 'mcp-server',
    id: 'registry:io.github.acme/files',
    server_id: 'io.github.acme/files',
    registry_name: 'io.github.acme/files',
    name: 'io.github.acme/files',
    display_name: 'Files',
    source: 'mcp-registry',
    installable: true,
    install_recipe: {
      kind: 'package',
      transport: 'stdio',
      command: 'npx',
      package: '@acme/files@2.0.0',
      runtime_arguments: [
        { type: 'positional', template: '-y', field_bindings: {} },
      ],
      package_arguments: [
        {
          type: 'named',
          name: '--workspace',
          template: '{value}',
          field_bindings: { value: 'workspace' },
        },
      ],
      environment: [
        {
          name: 'ACME_TOKEN',
          template: '{value}',
          field_bindings: { value: 'token' },
        },
      ],
      fields: [
        { id: 'workspace', label: 'Workspace', required: true, secret: false, format: 'filepath', choices: [] },
        { id: 'token', label: 'Token', required: true, secret: true, format: 'string', choices: [] },
      ],
    },
  };

  assert.deepEqual(
    resolveMcpInstallEntry(
      item,
      { workspace: '/srv/project with spaces', token: 'secret;not-a-shell-command' },
      'configuration required',
    ),
    {
      command: 'npx',
      args: ['-y', '@acme/files@2.0.0', '--workspace=/srv/project with spaces'],
      env: { ACME_TOKEN: 'secret;not-a-shell-command' },
    },
  );

  assert.throws(
    () => resolveMcpInstallEntry(item, { workspace: '/srv/project' }, 'configuration required'),
    /configuration required: Token/,
  );
});

test('Official MCP Registry remote recipes resolve URL variables before install', async () => {
  const requests = captureRequests();
  const item: CatalogMcpItem = {
    kind: 'mcp-server',
    id: 'registry:io.github.acme/calendar',
    server_id: 'io.github.acme/calendar',
    registry_name: 'io.github.acme/calendar',
    name: 'io.github.acme/calendar',
    display_name: 'Calendar',
    source: 'mcp-registry',
    installable: true,
    install_recipe: {
      kind: 'remote',
      transport: 'streamable-http',
      url: {
        template: 'https://{tenant}.example.test/mcp',
        field_bindings: { tenant: 'tenant' },
      },
      fields: [
        { id: 'tenant', label: 'Tenant', required: true, secret: false, format: 'string', choices: [] },
      ],
    },
  };

  await installMarketplaceTarget({
    runtimeUrl: 'http://127.0.0.1:61236',
    workspaceId: 'workspace',
    workspaceRoot: '/srv/project',
    messages,
    target: { kind: 'mcp-server', item },
    destination: 'global',
    mcpValues: { tenant: 'team-one' },
  });

  assert.deepEqual(requests[0].body, {
    alias: 'acme-calendar',
    entry: {
      args: [],
      env: {},
      url: 'https://team-one.example.test/mcp',
    },
    catalog_resource_id: 'io.github.acme/calendar',
    catalog_source: 'mcp-registry',
    catalog_metadata: {
      registry_name: 'io.github.acme/calendar',
      display_name: 'Calendar',
      transport: 'streamable-http',
    },
  });
});
