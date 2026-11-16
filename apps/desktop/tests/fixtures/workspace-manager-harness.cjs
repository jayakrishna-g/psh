const Module = require('node:module');
const { tmpdir } = require('node:os');

const originalLoad = Module._load;
try {
  Module._load = function(request, parent, isMain) {
    if (request === 'electron') return { app: {
      getVersion: () => '0.0.0-test', getPath: () => tmpdir(), getAppPath: () => process.cwd(), isPackaged: false,
    } };
    return originalLoad.call(this, request, parent, isMain);
  };
  require('tsx/cjs');
  exports.WorkspaceManager = require('../../src/main/workspaces/workspace-manager.ts').WorkspaceManager;
} finally {
  Module._load = originalLoad;
}

exports.managerWithRecords = records => {
  const values = { workspaces: records, removedWorkspaces: [], chatIds: {} };
  const manager = Object.create(exports.WorkspaceManager.prototype);
  manager.store = { get: key => values[key], set: (key, value) => { values[key] = value; } };
  return { manager, values };
};
