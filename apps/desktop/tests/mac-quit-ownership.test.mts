import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { QuitCleanupCoordinator } from '../src/main/app/quit-cleanup.ts';
import { BrowserLibraryService } from '../src/main/services/browser/BrowserLibraryService.ts';

// Execute the actual main/lifecycle quit wiring without starting the application,
// opening native dialogs, or connecting to a user's Runtime. AST extraction keeps
// every before-quit listener in scope, including one registered outside lifecycle.
function source(path: string) {
  return ts.createSourceFile(path, readFileSync(new URL(path, import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}
const main = source('../src/main/index.ts');
const lifecycle = source('../src/main/app/lifecycle.ts');
const runtime = source('../src/main/workspaces/orchestrator.ts');
const printer = ts.createPrinter();
const text = (node: ts.Node, file: ts.SourceFile) => printer.printNode(ts.EmitHint.Unspecified, node, file);
const quitListeners = (statements: ts.NodeArray<ts.Statement>) => statements.filter(statement => {
  if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
  const call = statement.expression;
  return ts.isPropertyAccessExpression(call.expression)
    && call.expression.expression.getText() === 'app' && call.expression.name.text === 'on'
    && ts.isStringLiteral(call.arguments[0]) && call.arguments[0].text === 'before-quit';
});

function fixture(t: TestContext) {
  const setup = lifecycle.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'setupAppLifecycle') as ts.FunctionDeclaration;
  const owner = runtime.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === 'Orchestrator') as ts.ClassDeclaration;
  const wiring = main.statements.find(node => ts.isVariableStatement(node) && node.declarationList.declarations.some(declaration =>
    ts.isCallExpression(declaration.initializer!) && declaration.initializer.expression.getText() === 'setupAppLifecycle')) as ts.VariableStatement;
  const options = (wiring.declarationList.declarations[0].initializer as ts.CallExpression).arguments[0] as ts.ObjectLiteralExpression;
  const cleanup = options.properties.find(node => ts.isPropertyAssignment(node) && node.name.getText() === 'onBeforeQuit') as ts.PropertyAssignment;
  const callbacks = new Set(['quitCleanup', 'keepRunningInBackground', 'beginCompleteQuit']);
  const declarations = setup.body!.statements.filter(node => ts.isVariableStatement(node)
    && node.declarationList.declarations.some(declaration => callbacks.has(declaration.name.getText())));
  const runtimeMethods = owner.members.filter(node => ts.isMethodDeclaration(node)
    && ['beginLocalRuntimeOperation', 'cancelRuntimeStartup'].includes(node.name.getText()));
  const effects: string[] = [];
  const savedHistory: string[][] = [];
  const browserLibrary = new BrowserLibraryService({
    load: () => null,
    save: data => {
      savedHistory.push(data.history.map(entry => entry.url));
      effects.push('browser-history:saved');
    },
  });
  t.after(() => browserLibrary.dispose());
  browserLibrary.recordVisit('https://example.test/quit-history');
  const app = Object.assign(new EventEmitter(), { dock: { hide: () => effects.push('dock:hidden') }, quit: () => effects.push('app:quit') });
  let choose!: (action: string) => void;
  const choice = new Promise<string>(resolve => { choose = resolve; });
  const window = { isDestroyed: () => false, close: () => effects.push('window:closed') };
  const context = {
    app, process: { platform: 'darwin' }, QuitCleanupCoordinator, browserLibrary,
    BrowserWindow: { getAllWindows: () => [window] }, getMainWindow: () => window,
    runtimeTray: {}, systemResumeRecoveryTimer: null, shutdownInProgress: false,
    completeQuitRequested: false, macQuitChoiceInFlight: false,
    showMacQuitChoice: () => choice,
    runtimePowerPolicy: { stop: () => effects.push('power:stopped') },
    ptyManager: { killAll: () => effects.push('pty:stopped') },
    desktopMcpAttachedRuntimePublisher: { stop: () => effects.push('mcp-publisher:stopped') },
    desktopMcpHost: { stop: () => effects.push('mcp-host:stopped') },
    ghostModeController: { dispose: () => effects.push('ghost:stopped') },
    desktopPetWindowController: { dispose: () => effects.push('pet:stopped') },
    sshService: { shutdownConnections: async () => { effects.push('ssh:stopped'); } },
    log: { warn: (...args: unknown[]) => assert.fail(args.join(' ')) },
    clearTimeout,
    cancelledStartup: () => effects.push('runtime-startup:cancelled'),
    preparedQuit: () => effects.push('runtime:stopped'),
  };
  const code = `
    class RuntimeOwner {
      localRuntimeGeneration = 0;
      ws = { getRuntimeCli: () => ({ cancelStartup: cancelledStartup }) };
      ${runtimeMethods.map(node => text(node, runtime)).join('\n')}
      async prepareForQuit() { preparedQuit(); }
    }
    const orchestrator = new RuntimeOwner();
    const onBeforeQuit = ${text(cleanup.initializer, main)};
    ${quitListeners(main.statements).map(node => text(node, main)).join('\n')}
    ${declarations.map(node => text(node, lifecycle)).join('\n')}
    ${quitListeners(setup.body!.statements).map(node => text(node, lifecycle)).join('\n')}
    orchestrator;
  `;
  const orchestrator = runInNewContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
  const request = (expectPrevented = true) => {
    let prevented = false;
    app.emit('before-quit', { preventDefault: () => { prevented = true; } });
    assert.equal(prevented, expectPrevented, 'Only completed cleanup permits quitting');
  };
  return { effects, savedHistory, orchestrator, choose, request };
}

for (const action of ['cancel', 'keep-running']) {
  test(`macOS ${action} preserves local generation and live host services`, async t => {
    const state = fixture(t);
    const generation = state.orchestrator.localRuntimeGeneration;
    state.request();
    assert.equal(state.orchestrator.localRuntimeGeneration, generation, 'Waiting for the quit decision cannot retire in-flight work');
    assert.deepEqual(state.effects, []);
    state.choose(action);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state.orchestrator.localRuntimeGeneration, generation, 'Cancelled/background quit retains the same Runtime authority');
    assert.deepEqual(state.effects, action === 'keep-running' ? ['window:closed', 'dock:hidden'] : []);
    assert.deepEqual(state.savedHistory, [], 'A cancelled/background quit does not invoke coordinated history cleanup');
  });
}

test('confirmed macOS quit retires host services once before Runtime shutdown', async t => {
  const state = fixture(t);
  state.request();
  state.choose('quit');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.orchestrator.localRuntimeGeneration, 1);
  assert.deepEqual(state.savedHistory, [['https://example.test/quit-history']], 'Pending browser visits are persisted before quitting');
  assert.deepEqual(state.effects, [
    'power:stopped', 'pty:stopped', 'browser-history:saved', 'runtime-startup:cancelled',
    'mcp-publisher:stopped', 'mcp-host:stopped', 'ghost:stopped', 'pet:stopped',
    'ssh:stopped', 'runtime:stopped', 'app:quit',
  ]);
  const completed = [...state.effects];
  state.request(false);
  assert.equal(state.orchestrator.localRuntimeGeneration, 1);
  assert.deepEqual(state.effects, completed, 'The subsequent native quit event does not repeat cleanup');
});
