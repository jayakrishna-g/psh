// Node contract tests exercise Electron-unavailable fallbacks. In plain Node,
// require('electron') normally returns the executable path, not Electron APIs.
// Avoid requiring the native download just to obtain that non-API value.
// Native tests intentionally run without this preload.
const { resolve } = require('node:path');
const id = require.resolve('electron', { paths: [resolve(__dirname, '../apps/desktop')] });
require.cache[id] = { id, filename: id, loaded: true, exports: 'electron-unavailable-in-node-tests' };
