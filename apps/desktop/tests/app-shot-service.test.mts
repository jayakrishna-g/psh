import assert from 'node:assert/strict';
import test from 'node:test';

import {
  APP_SHOT_TEST_CONSTANTS,
  AppShotService,
  type AppShotDesktopSource,
  type AppShotGetSourcesOptions,
  type AppShotNativeImage,
} from '../src/main/services/app-shot/AppShotService.ts';

test('Wayland prevents overlapping native choosers', async () => {
  let resolveSelection!: (value: AppShotDesktopSource[]) => void;
  let calls = 0;
  const service = new AppShotService({
    platform: 'linux',
    environment: { XDG_SESSION_TYPE: 'wayland' },
    getOwnSourceIds: () => [],
    getSources: () => {
      calls += 1;
      return new Promise((resolve) => { resolveSelection = resolve; });
    },
  });
  const pending = service.openPicker();
  assert.deepEqual(await service.openPicker(), { status: 'cancelled' });
  assert.equal(calls, 1);
  resolveSelection([source('window:20:0', 'Selected')]);
  assert.equal((await pending).status, 'captured');
  const next = service.openPicker();
  assert.equal(calls, 2);
  resolveSelection([]);
  assert.deepEqual(await next, { status: 'cancelled' });
});

function image({
  dataUrl = 'data:image/png;base64,cHJldmlldw==',
  bytes = [1, 2, 3],
  width = 1280,
  height = 720,
  empty = false,
}: {
  dataUrl?: string;
  bytes?: number[];
  width?: number;
  height?: number;
  empty?: boolean;
} = {}): AppShotNativeImage {
  return {
    isEmpty: () => empty,
    toDataURL: () => dataUrl,
    toPNG: () => new Uint8Array(bytes),
    getSize: () => ({ width, height }),
  };
}

function source(
  id: string,
  name: string,
  options: { thumbnail?: AppShotNativeImage; appIcon?: AppShotNativeImage | null } = {},
): AppShotDesktopSource {
  return {
    id,
    name,
    thumbnail: options.thumbnail ?? image(),
    appIcon: options.appIcon ?? image({ dataUrl: 'data:image/png;base64,aWNvbg==' }),
  };
}

function harness({
  platform = 'darwin',
  environment = {},
  screenAccessStatus = 'granted',
  sources = [],
}: {
  platform?: NodeJS.Platform;
  environment?: NodeJS.ProcessEnv;
  screenAccessStatus?: string;
  sources?: AppShotDesktopSource[];
} = {}) {
  const calls: AppShotGetSourcesOptions[] = [];
  const warnings: unknown[] = [];
  let settingsOpenCount = 0;
  let currentSources = sources;
  const service = new AppShotService({
    platform,
    environment,
    getSources: async (options) => {
      calls.push(options);
      return currentSources;
    },
    getOwnSourceIds: () => ['window:10:0'],
    getScreenAccessStatus: () => screenAccessStatus,
    openScreenRecordingSettings: async () => { settingsOpenCount += 1; },
    now: () => new Date('2026-08-08T12:34:56.789Z'),
    logger: { warn: (...args) => warnings.push(args) },
  });
  return {
    service,
    calls,
    warnings,
    get settingsOpenCount() { return settingsOpenCount; },
    setSources: (next: AppShotDesktopSource[]) => { currentSources = next; },
  };
}

test('custom picker lists bounded external windows with previews and icons', async () => {
  const external = source('window:20:0', '  Browser – docs  ');
  const externalTab = source('window:21:1', 'Browser tab');
  const ownById = source('window:10:0', 'Cairnly');
  const ownByTopLevelWindow = source('window:10:1', 'Cairnly dialog');
  const subject = harness({
    sources: [ownById, external, externalTab, ownByTopLevelWindow],
  });

  const result = await subject.service.openPicker();

  assert.deepEqual(subject.calls, [{
    types: ['window'],
    thumbnailSize: APP_SHOT_TEST_CONSTANTS.LIST_THUMBNAIL_SIZE,
    fetchWindowIcons: true,
  }]);
  assert.deepEqual(result, {
    status: 'sources',
    sources: [{
      id: 'window:20:0',
      title: 'Browser – docs',
      previewDataUrl: 'data:image/png;base64,cHJldmlldw==',
      appIconDataUrl: 'data:image/png;base64,aWNvbg==',
    }, {
      id: 'window:21:1',
      title: 'Browser tab',
      previewDataUrl: 'data:image/png;base64,cHJldmlldw==',
      appIconDataUrl: 'data:image/png;base64,aWNvbg==',
    }],
  });
});

test('capture re-enumerates the selected source and returns bounded PNG bytes', async () => {
  const subject = harness();
  subject.setSources([
    source('window:20:0', 'Browser', {
      thumbnail: image({ bytes: [9, 8, 7], width: 2048, height: 1152 }),
    }),
  ]);

  const result = await subject.service.captureSource('window:20:0');

  assert.deepEqual(subject.calls, [{
    types: ['window'],
    thumbnailSize: APP_SHOT_TEST_CONSTANTS.CAPTURE_THUMBNAIL_SIZE,
    fetchWindowIcons: false,
  }]);
  assert.equal(result.status, 'captured');
  if (result.status !== 'captured') return;
  assert.deepEqual(Array.from(result.capture.bytes), [9, 8, 7]);
  assert.equal(result.capture.width, 2048);
  assert.equal(result.capture.height, 1152);
  assert.equal(result.capture.fileName, 'appshot-2026-08-08T12-34-56-789Z.png');
});

test('Wayland delegates selection to PipeWire and returns its one selected source directly', async () => {
  const subject = harness({
    platform: 'linux',
    environment: { XDG_SESSION_TYPE: 'wayland' },
    sources: [source('window:30:0', 'Portal selection')],
  });

  const result = await subject.service.openPicker();

  assert.equal(result.status, 'captured');
  assert.deepEqual(subject.calls[0], {
    types: ['window'],
    thumbnailSize: APP_SHOT_TEST_CONSTANTS.CAPTURE_THUMBNAIL_SIZE,
    fetchWindowIcons: false,
  });
});

test('a WAYLAND_DISPLAY session also delegates selection to the portal', async () => {
  const subject = harness({
    platform: 'linux',
    environment: { WAYLAND_DISPLAY: 'wayland-0' },
    sources: [source('window:30:0', 'Portal selection')],
  });

  const result = await subject.service.openPicker();

  assert.equal(result.status, 'captured');
  assert.equal(subject.calls.length, 1);
  assert.deepEqual(subject.calls[0]?.thumbnailSize, APP_SHOT_TEST_CONSTANTS.CAPTURE_THUMBNAIL_SIZE);
});

test('macOS denied screen access is reported before enumerating windows', async () => {
  const subject = harness({ screenAccessStatus: 'denied' });

  assert.deepEqual(await subject.service.openPicker(), { status: 'permission-required' });
  assert.deepEqual(subject.calls, []);
});

test('macOS permission recovery opens Screen Recording settings', async () => {
  const subject = harness({ platform: 'darwin', screenAccessStatus: 'denied' });

  assert.deepEqual(
    await subject.service.openScreenRecordingSettings(),
    { status: 'opened' },
  );
  assert.equal(subject.settingsOpenCount, 1);
});

test('stale and invalid source ids fail closed without capturing another window', async () => {
  const subject = harness({ sources: [source('window:20:0', 'Browser')] });

  assert.deepEqual(
    await subject.service.captureSource('window:missing:0'),
    { status: 'failed', code: 'source-unavailable' },
  );
  assert.deepEqual(
    await subject.service.captureSource('screen:1:0'),
    { status: 'failed', code: 'source-unavailable' },
  );
});
