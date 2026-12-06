import assert from 'node:assert/strict';
import test from 'node:test';

import type { OnboardingItem, OnboardingItemStatus } from '../src/shared/onboarding-types.ts';
import { ONBOARDING_ITEMS } from '../src/main/services/onboarding/definitions.ts';
import {
  buildBrewInstallCommand,
  buildCliInstallCommand,
  buildGitLabLoginCommand,
  cliIdentityForDesktopVersion,
  cliInstallAvailability,
  commandInstallStatus,
  quoteWindowsShellToken,
  runInstall,
} from '../src/main/services/onboarding/utils/commands.ts';
import {
  clearOnboardingCompletionIfBlocked,
  createCompletedOnboardingState,
  createDefaultOnboardingState,
  deriveOnboardingSession,
  mergeOnboardingItemProgress,
  normalizeOnboardingState,
  setOnboardingItemProgress,
  shouldPersistMergedOnboardingItemProgress,
} from '../src/main/services/onboarding/state.ts';
import { createRuntimeService } from '../src/main/services/onboarding/services/runtime.ts';
import { createAccountLoginService } from '../src/main/services/onboarding/services/account-login.ts';
import type { OnboardingServiceContext } from '../src/main/services/onboarding/types.ts';

function testItems(statuses: Partial<Record<string, OnboardingItemStatus>>): OnboardingItem[] {
  return ONBOARDING_ITEMS.map((definition) => ({
    id: definition.id,
    stepId: definition.stepId,
    serviceId: definition.serviceId,
    label: definition.label,
    description: definition.description,
    required: definition.required,
    status: statuses[definition.id] ?? 'pending',
    detail: null,
    error: null,
    actions: [],
    metadata: {},
    updatedAt: '2026-01-01T00:00:00.000Z',
  }));
}

test('quoteWindowsShellToken quotes spaces/metachars for cmd.exe (shell:true spawns)', () => {
  // Safe tokens pass through unquoted.
  assert.equal(quoteWindowsShellToken('install'), 'install');
  assert.equal(quoteWindowsShellToken('--force'), '--force');
  assert.equal(quoteWindowsShellToken('cairnly-cli@1.2.3'), 'cairnly-cli@1.2.3');
  // A VSIX path under a username with a space must be quoted as one token —
  // the bug this guards against (cmd.exe would split it into two args).
  assert.equal(
    quoteWindowsShellToken('C:\\Users\\First Last\\AppData\\Local\\Temp\\x.vsix'),
    '"C:\\Users\\First Last\\AppData\\Local\\Temp\\x.vsix"',
  );
  // Shell metacharacters get wrapped so cmd.exe can't interpret them.
  assert.equal(quoteWindowsShellToken('a&b'), '"a&b"');
  assert.equal(quoteWindowsShellToken('a|b'), '"a|b"');
  assert.equal(quoteWindowsShellToken(''), '""');
  // A LONE % / ! (no matching pair, e.g. a path component) is harmless and passes
  // through — unquoted when there's nothing else to escape, quoted alongside a space.
  assert.equal(quoteWindowsShellToken('ev%il'), 'ev%il');
  assert.equal(quoteWindowsShellToken('100%done'), '100%done');
  assert.equal(quoteWindowsShellToken('C:\\Users\\ev%il dir\\x.vsix'), '"C:\\Users\\ev%il dir\\x.vsix"');
});

test('quoteWindowsShellToken fails closed on what cmd.exe cannot quote safely', () => {
  // %VAR% / !VAR! expansion survives double-quoting in cmd.exe, and a literal "
  // can break out of the quoted span — none of which can be reliably escaped on
  // the cmd.exe command line, so they are rejected rather than silently mangled.
  assert.throws(() => quoteWindowsShellToken('%TEMP%\\x.vsix'), /%VAR% expansion/);
  assert.throws(() => quoteWindowsShellToken('%EVIL%'), /%VAR% expansion/);
  assert.throws(() => quoteWindowsShellToken('C:\\a%ProgramFiles(x86)%\\b'), /%VAR% expansion/);
  assert.throws(() => quoteWindowsShellToken('!USERPROFILE!'), /!VAR! delayed expansion/);
  assert.throws(() => quoteWindowsShellToken('say "hi"'), /a quote or newline/);
  assert.throws(() => quoteWindowsShellToken('a\nb'), /a quote or newline/);
});

test('normalizeOnboardingState keeps safe defaults for malformed data', () => {
  const state = normalizeOnboardingState({
    completedAt: 42,
    completedSteps: ['runtime', 'bad-step', 'login', 'open'],
    skippedSteps: 'nope',
    tours: { seen: { a: '2026-01-01', b: 1 }, completed: null },
  });

  assert.equal(state.completedAt, null);
  assert.equal(state.items['runtime-ready']?.status, 'complete');
  assert.equal(state.items['account-login']?.status, 'complete');
  assert.equal(state.items['cairnly-cli'], undefined);
  assert.deepEqual(state.tours.seen, { a: '2026-01-01' });
});

test('createDefaultOnboardingState starts incomplete with item-level progress empty', () => {
  const state = createDefaultOnboardingState();

  assert.equal(state.completedAt, null);
  assert.deepEqual(state.items, {});
  assert.deepEqual(state.tours.completed, {});
});

test('active onboarding only contains runtime and login items', () => {
  assert.deepEqual(ONBOARDING_ITEMS.map((item) => item.id), ['runtime-ready', 'account-login']);

  assert.deepEqual(Array.from(new Set(ONBOARDING_ITEMS.map((item) => item.stepId))), ['runtime', 'login']);
});

test('completed legacy state backfills required items', () => {
  const state = normalizeOnboardingState({
    completedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });

  assert.equal(state.items['runtime-ready']?.status, 'complete');
  // Cairnly Cloud is optional, so a legacy completion leaves it skipped.
  assert.equal(state.items['account-login']?.status, 'skipped');
  assert.equal(state.items['theme-choice'], undefined);
});

test('createCompletedOnboardingState completes the runtime and skips optional Cairnly Cloud', () => {
  const state = createCompletedOnboardingState({ optionalStatus: 'skipped' });

  assert.ok(state.completedAt);
  assert.equal(state.items['runtime-ready']?.status, 'complete');
  assert.equal(state.items['account-login']?.status, 'skipped');
  assert.equal(state.items['theme-choice'], undefined);
});

test('createCompletedOnboardingState can preserve tour acknowledgements', () => {
  const state = createCompletedOnboardingState({
    optionalStatus: 'skipped',
    completedAt: '2026-01-01T00:00:00.000Z',
    tours: {
      seen: { 'desktop-onboarding-v1': '2026-01-02T00:00:00.000Z' },
      completed: { 'desktop-onboarding-v1': '2026-01-02T00:00:00.000Z' },
      resetAt: null,
    },
  });

  assert.equal(state.completedAt, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(state.tours.completed, {
    'desktop-onboarding-v1': '2026-01-02T00:00:00.000Z',
  });
});

test('deriveOnboardingSession only blocks completion on required incomplete items', () => {
  const state = createDefaultOnboardingState();
  const blocked = deriveOnboardingSession(state, testItems({}));

  assert.equal(blocked.canComplete, false);
  assert.equal(blocked.completedAt, null);
  // Cairnly Cloud sign-in never blocks onboarding; only the runtime does.
  assert.deepEqual(blocked.blockingItemIds, ['runtime-ready']);

  const ready = deriveOnboardingSession(state, testItems({
    'runtime-ready': 'complete',
    'account-login': 'pending',
  }));

  assert.equal(ready.canComplete, true);
  assert.deepEqual(ready.blockingItemIds, []);
});

test('deriveOnboardingSession preserves stored completion when live required checks regress', () => {
  const state = createCompletedOnboardingState({ optionalStatus: 'skipped' });
  const session = deriveOnboardingSession(state, testItems({
    'runtime-ready': 'pending',
    'account-login': 'complete',
  }));

  assert.equal(Boolean(state.completedAt), true);
  assert.equal(session.canComplete, false);
  assert.equal(session.completedAt, state.completedAt);
  assert.deepEqual(session.blockingItemIds, ['runtime-ready']);
});

test('onboarding session healing persists required live regressions without revoking completion', () => {
  const runtimeDefinition = ONBOARDING_ITEMS.find((item) => item.id === 'runtime-ready')!;
  const storedState = createCompletedOnboardingState({ optionalStatus: 'skipped' });
  const stored = storedState.items['runtime-ready'];
  const live = {
    status: 'pending' as const,
    detail: "We're getting the runtime ready for you.",
    error: null,
    metadata: { runtimeStatus: 'starting' },
  };
  const merged = mergeOnboardingItemProgress(runtimeDefinition, stored, live);

  assert.equal(shouldPersistMergedOnboardingItemProgress(runtimeDefinition, stored, live, merged), true);

  const regressedState = setOnboardingItemProgress(storedState, runtimeDefinition, merged.status, {
    error: merged.error,
    metadata: merged.metadata,
  });
  const healedState = clearOnboardingCompletionIfBlocked(regressedState, testItems({
    'runtime-ready': 'pending',
    'account-login': 'complete',
  }));

  assert.equal(healedState.completedAt, storedState.completedAt);
  assert.equal(healedState.items['runtime-ready']?.status, 'pending');
  assert.equal(healedState.items['runtime-ready']?.metadata.runtimeStatus, 'starting');
});

test('live required-item metadata overrides stale stored runtime status', async () => {
  const runtimeDefinition = ONBOARDING_ITEMS.find((item) => item.id === 'runtime-ready')!;
  const stored = setOnboardingItemProgress(
    createDefaultOnboardingState(),
    runtimeDefinition,
    'complete',
    {
      metadata: {
        runtimeStatus: 'ready',
        runtimeUrl: 'http://127.0.0.1:7000',
      },
    },
  ).items['runtime-ready'];

  const merged = mergeOnboardingItemProgress(runtimeDefinition, stored, {
    status: 'pending',
    detail: "We're getting the runtime ready for you.",
    error: null,
    metadata: {
      runtimeStatus: 'starting',
      runtimeUrl: null,
    },
  });

  assert.equal(merged.status, 'pending');
  assert.equal(merged.metadata.runtimeStatus, 'starting');
  assert.equal(merged.metadata.runtimeUrl, null);
});

test('live complete status clears stale action failure metadata', async () => {
  const runtimeDefinition = ONBOARDING_ITEMS.find((item) => item.id === 'runtime-ready')!;
  const stored = setOnboardingItemProgress(
    createDefaultOnboardingState(),
    runtimeDefinition,
    'failed',
    {
      error: 'Lock file is already being held',
      metadata: {
        actionId: 'install',
        message: 'Lock file is already being held',
      },
    },
  ).items['runtime-ready'];

  const merged = mergeOnboardingItemProgress(runtimeDefinition, stored, {
    status: 'complete',
    detail: "You're all set — the runtime is running.",
    error: null,
    metadata: {
      runtimeStatus: 'ready',
      runtimeUrl: 'http://127.0.0.1:7000',
    },
  });

  assert.equal(merged.status, 'complete');
  assert.equal(merged.error, null);
  assert.equal(merged.metadata.message, undefined);
  assert.equal(merged.metadata.actionId, undefined);
  assert.equal(merged.metadata.runtimeStatus, 'ready');
});

test('buildBrewInstallCommand installs glab with Homebrew', () => {
  assert.equal(buildBrewInstallCommand('glab'), 'brew install glab');
});

test('buildGitLabLoginCommand scopes login to configured host when present', () => {
  assert.equal(
    buildGitLabLoginCommand('https://gitlab.example.com/'),
    'glab auth login --hostname gitlab.example.com',
  );
  assert.equal(buildGitLabLoginCommand(null), 'glab auth login');
});

test('buildCliInstallCommand uses explicit package, version, and registry', () => {
  assert.equal(
    buildCliInstallCommand({
      packageName: 'cairnly-cli',
      version: '1.2.3',
      registry: 'https://registry.example/',
    }),
    'npm install -g cairnly-cli@1.2.3 --registry https://registry.example/',
  );
});

test('commandInstallStatus treats broken or mismatched CLI versions as updateable', () => {
  assert.equal(commandInstallStatus(null, null, '1.2.3'), 'not_installed');
  assert.equal(commandInstallStatus('/usr/local/bin/cairnly', null, '1.2.3'), 'outdated');
  assert.equal(commandInstallStatus('/usr/local/bin/cairnly', '1.2.2', '1.2.3'), 'outdated');
  assert.equal(commandInstallStatus('/usr/local/bin/cairnly', '1.2.3', '1.2.3'), 'installed');
});

test('cliInstallAvailability requires Node.js and npm', () => {
  assert.deepEqual(cliInstallAvailability(null, '/usr/local/bin/npm'), {
    canInstall: false,
    installBlockedReason: 'Node.js is required to install the Cairnly CLI.',
  });
  assert.deepEqual(cliInstallAvailability('/usr/local/bin/node', null), {
    canInstall: false,
    installBlockedReason: 'npm is required to install the Cairnly CLI.',
  });
  assert.deepEqual(cliInstallAvailability('/usr/local/bin/node', '/usr/local/bin/npm'), {
    canInstall: true,
    installBlockedReason: null,
  });
});

test('cliIdentityForDesktopVersion does not pair beta desktop with stable CLI package', () => {
  assert.deepEqual(
    cliIdentityForDesktopVersion('26.605.0-beta.1', {
      variant: 'dev',
      cliCommand: 'cairnly-dev',
      cliPackageName: 'cairnly-cli',
    }),
    { commandName: 'cairnly-beta', packageName: 'cairnly-cli-beta' },
  );
  assert.deepEqual(
    cliIdentityForDesktopVersion('26.605.0-beta.1', {
      variant: 'beta',
      cliCommand: 'cairnly-beta',
      cliPackageName: 'cairnly-cli-beta',
    }),
    { commandName: 'cairnly-beta', packageName: 'cairnly-cli-beta' },
  );
  assert.deepEqual(
    cliIdentityForDesktopVersion('26.605.0', {
      variant: 'prod',
      cliCommand: 'cairnly',
      cliPackageName: 'cairnly-cli',
      electronUpdateChannel: 'beta',
    }),
    { commandName: 'cairnly-beta', packageName: 'cairnly-cli-beta' },
  );
  assert.deepEqual(
    cliIdentityForDesktopVersion('26.605.0', {
      variant: 'prod',
      cliCommand: 'cairnly',
      cliPackageName: 'cairnly-cli',
    }),
    { commandName: 'cairnly', packageName: 'cairnly-cli' },
  );
  assert.deepEqual(
    cliIdentityForDesktopVersion('26.605.0', {
      variant: 'dev',
      cliCommand: 'cairnly-dev',
      cliPackageName: 'cairnly-cli',
    }),
    { commandName: 'cairnly-dev', packageName: 'cairnly-cli-dev' },
  );
  assert.deepEqual(
    cliIdentityForDesktopVersion('26.605.0', {
      variant: 'dev',
      cliCommand: 'cairnly-beta',
      cliPackageName: 'cairnly-cli-beta',
    }),
    { commandName: 'cairnly-dev', packageName: 'cairnly-cli-dev' },
  );
  assert.deepEqual(
    cliIdentityForDesktopVersion('26.605.0', {
      variant: 'prod',
      cliCommand: 'cairnly-beta',
      cliPackageName: 'cairnly-cli-beta',
    }),
    { commandName: 'cairnly', packageName: 'cairnly-cli' },
  );
});

test('runInstall includes installer output when a command exits nonzero', async () => {
  const result = await runInstall(process.execPath, [
    '-e',
    "console.error('package version was not found'); process.exit(7)",
  ]);

  assert.equal(result.ok, false);
  assert.match(result.message, /Installer exited with code 7/);
  assert.match(result.message, /package version was not found/);
});

test('runtime onboarding setup only reports success when orchestrator post-condition is ready', async () => {
  let ensureCalled = false;
  const service = createRuntimeService({
    orchestrator: {
      retryRuntimeStartupFromUser: async () => {
        ensureCalled = true;
        return { authenticated: false, runtimeUrl: 'http://127.0.0.1:6123' };
      },
      isRuntimeTrulyReady: () => false,
      getDebugInfo: () => ({
        user: null,
        runtime: {
          runtimeStatus: 'error',
          runtimeError: 'Your app is out of date. Please update to continue.',
          runtimeErrorCode: 'client_version_incompatible',
          runtimeUrl: 'http://127.0.0.1:6123',
          phase: 'runtime_install_failed',
        },
      }),
    },
  } as unknown as OnboardingServiceContext);

  const result = await service.runAction?.({
    itemId: 'runtime-ready',
    actionId: 'setup',
  });

  assert.equal(ensureCalled, true);
  assert.deepEqual(result, {
    ok: false,
    message: 'Your app is out of date. Please update to continue.',
  });
});

test('runtime onboarding setup reports ready after the orchestrator post-condition passes', async () => {
  const service = createRuntimeService({
    orchestrator: {
      retryRuntimeStartupFromUser: async () => ({ authenticated: true, runtimeUrl: 'http://127.0.0.1:6123' }),
      isRuntimeTrulyReady: () => true,
      getDebugInfo: () => ({
        user: { id: 'user-1' },
        runtime: {
          runtimeStatus: 'ready',
          runtimeError: null,
          runtimeErrorCode: null,
          runtimeUrl: 'http://127.0.0.1:6123',
          phase: 'runtime_ready',
        },
      }),
    },
  } as unknown as OnboardingServiceContext);

  const result = await service.runAction?.({
    itemId: 'runtime-ready',
    actionId: 'setup',
  });

  assert.deepEqual(result, {
    ok: true,
    message: 'Runtime is ready.',
  });
});

test('runtime onboarding only exposes and runs database rebuild after explicit confirmation', async () => {
  let rebuildCalls = 0;
  const service = createRuntimeService({
    orchestrator: {
      retryRuntimeStartupFromUser: async () => ({ authenticated: false, runtimeUrl: null }),
      rebuildRuntimeDatabaseFromUser: async (confirmed: boolean) => {
        assert.equal(confirmed, true);
        rebuildCalls += 1;
        return {
          chat_recovery_deferred: false,
          recovered_chat_count: 2,
        };
      },
      isRuntimeTrulyReady: () => true,
      getDebugInfo: () => ({
        user: null,
        runtime: {
          runtimeStatus: 'error',
          runtimeError: 'Database migration failed.',
          runtimeErrorCode: 'migration_failed_terminal',
          runtimeUrl: null,
          phase: 'runtime_error',
        },
      }),
    },
  } as unknown as OnboardingServiceContext);

  const status = await service.getStatus();
  assert.deepEqual(status.actions?.map((action) => action.id), ['rebuild-database']);

  const refused = await service.runAction?.({
    itemId: 'runtime-ready',
    actionId: 'rebuild-database',
  });
  assert.equal(refused?.ok, false);
  assert.equal(rebuildCalls, 0);

  const rebuilt = await service.runAction?.({
    itemId: 'runtime-ready',
    actionId: 'rebuild-database',
    payload: { confirmed: true },
  });
  assert.deepEqual(rebuilt, { ok: true, message: 'Database rebuilt. Recovered 2 chats.' });
  assert.equal(rebuildCalls, 1);
});

function accountLoginContext(options: { runtimeReady: boolean; available: boolean; account: { id: string; username?: string } | null }) {
  return {
    orchestrator: {
      getDebugInfo: () => ({
        runtime: {
          runtimeStatus: options.runtimeReady ? 'ready' : 'starting',
          runtimeUrl: options.runtimeReady ? 'http://127.0.0.1:7000' : null,
        },
        user: options.runtimeReady ? { id: 'ada', username: 'ada' } : null,
      }),
      getCloudAccountStatus: () => ({ available: options.available, account: options.account }),
      isCloudConnected: () => Boolean(options.account),
      ensureAppRuntime: async () => ({ authenticated: options.runtimeReady, runtimeUrl: null }),
    },
  } as unknown as OnboardingServiceContext;
}

test('the Cairnly Cloud onboarding item is optional and never blocks onboarding', async () => {
  const definition = ONBOARDING_ITEMS.find((item) => item.id === 'account-login')!;
  assert.equal(definition.required, false);

  const notConnected = await createAccountLoginService(accountLoginContext({ runtimeReady: true, available: true, account: null })).getStatus();
  assert.equal(notConnected.status, 'pending');
  assert.equal(notConnected.actions?.[0]?.disabled, false);

  const noCloudBuild = await createAccountLoginService(accountLoginContext({ runtimeReady: true, available: false, account: null })).getStatus();
  assert.equal(noCloudBuild.status, 'skipped');
  assert.equal(noCloudBuild.actions?.[0]?.disabled, true);

  const connected = await createAccountLoginService(accountLoginContext({ runtimeReady: true, available: true, account: { id: 'cloud-1', username: 'ada' } })).getStatus();
  assert.equal(connected.status, 'complete');

  const session = deriveOnboardingSession(createDefaultOnboardingState(), testItems({
    'runtime-ready': 'complete',
    'account-login': 'pending',
  }));
  assert.equal(session.canComplete, true, 'a ready runtime alone completes onboarding');
});
