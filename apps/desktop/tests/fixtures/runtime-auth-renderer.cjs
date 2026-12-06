const { build } = require('esbuild');
const { createContext, runInContext } = require('node:vm');
const path = require('node:path');

// A separate JS realm is essential: main's process-local token map must not
// accidentally authorize the renderer, as it would in a single-realm test.
let bundle;
async function buildRuntimeAuthRenderer() {
  bundle ??= build({
    stdin: {
      contents: `
        import '../../src/renderer/src/providers/host-state-provider';
        import { runtimeJson } from 'cairnly-runtime-bindings/api';
        export const fetchWorkspaces = (url) => runtimeJson(url, '/api/workspaces');
        export { runtimeAuthTokenForUrl } from 'cairnly-runtime-bindings/runtime-auth';
        export { configureRuntimeClientIdentity } from 'cairnly-runtime-bindings/client-identity';
        export { desktopStreamRegistry } from '../../src/renderer/src/lib/desktop-stream-manager';
        export let receivedState = null;
        window.electronAPI.onHostMessage(message => {
          if (message.type === 'initState') receivedState = message.state;
          if (message.type === 'statePatch') receivedState = { ...receivedState, ...message.patch };
        });
      `,
      resolveDir: __dirname,
      sourcefile: 'runtime-auth-renderer.ts',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    globalName: 'renderer',
    tsconfig: path.resolve(__dirname, '../../tsconfig.json'),
    define: { 'process.env.NODE_ENV': '"test"', 'import.meta.env': '{}' },
    logLevel: 'silent',
  });
  return (await bundle).outputFiles[0].text;
}

async function createRuntimeAuthRenderer() {
  const callbacks = {};
  const messages = [];
  const context = createContext({
    console, URL, URLSearchParams, fetch, Headers, Request, Response,
    AbortController, AbortSignal, TextEncoder, TextDecoder,
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    navigator: { language: 'en-US', languages: ['en-US'] },
    electronAPI: {
      onHostMessage: (callback) => { (callbacks['host-message'] ??= []).push(callback); },
      onDesktopState: (callback) => { (callbacks['desktop-state'] ??= []).push(callback); },
      sendMessage: (message) => { messages.push(message); },
    },
  });
  runInContext('window = globalThis; self = globalThis;', context);
  runInContext(await buildRuntimeAuthRenderer(), context);
  return {
    api: context.renderer,
    messages,
    receive: (channel, payload) => callbacks[channel]?.forEach(callback => callback(structuredClone(payload))),
    close: () => context.renderer.desktopStreamRegistry.disconnectAll(),
  };
}

module.exports = { createRuntimeAuthRenderer, buildRuntimeAuthRenderer };
