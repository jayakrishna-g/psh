import assert from 'node:assert/strict';
import test from 'node:test';

import { ARTIFACT_PROBE_SCRIPT } from 'cairnly-runtime-bindings/artifact';

import {
  parseArtifactRenderRequest,
  renderArtifact,
  type ArtifactRenderRequest,
  type ArtifactRenderSurface,
  type RenderTiming,
} from '../src/main/services/artifact-render/render-artifact.ts';
import { DesktopMcpToolRouter } from '../src/main/services/desktop-mcp/DesktopMcpToolRouter.ts';
import { desktopToolResult } from '../src/main/services/desktop-mcp/process/tool-result.ts';

type State = { error: string | null; mounted: boolean; quietMs: number; fontsLoaded: boolean };

const SETTLED: State = { error: null, mounted: true, quietMs: 900, fontsLoaded: true };
const INSPECTION = {
  canvases: [{ width: 1240, height: 1754 }],
  issues: [{ type: 'small-text', line: 12, element: 'p', text: 'Fine print', detail: 'is 14px, too small to read here (under 18px)' }],
  outline: [],
};

function fakeSurface({
  states = [SETTLED],
  drawn = { width: 1240, height: 1754, fixed: true },
  errors = [] as string[],
  contentHeight = (width: number) => Math.round(200_000 / width),
  // Reads after a resize that still see the old layout (a debounced handler).
  lagReads = 0,
} = {}) {
  const calls: string[] = [];
  let width = 0;
  let laidOutWidth = 0;
  let readsSinceResize = 0;
  const written: string[] = [];
  const inspected: unknown[] = [];
  let stateIndex = 0;
  const surface: ArtifactRenderSurface = {
    async open(openWidth, height, background) {
      width = laidOutWidth = openWidth;
      calls.push(`open ${openWidth}x${height}${background ? ` on ${background}` : ''}`);
    },
    async write(html) { calls.push('write'); written.push(html); },
    async evaluate<T>(script: string): Promise<T> {
      if (script === ARTIFACT_PROBE_SCRIPT) { calls.push('probe'); return undefined as T; }
      if (script === 'window.__cairnlyProbe.state()') {
        const state = states[Math.min(stateIndex, states.length - 1)];
        stateIndex += 1;
        return state as T;
      }
      if (script === 'window.__cairnlyProbe.size()') return drawn as T;
      // What the reply's frame measures: the page's content height at the width it last laid out for.
      if (script.includes('scrollHeight')) {
        readsSinceResize += 1;
        if (readsSinceResize > lagReads) laidOutWidth = width;
        return contentHeight(laidOutWidth) as T;
      }
      if (script.includes('requestAnimationFrame')) return true as T;
      const inspect = /^window\.__cairnlyProbe\.inspect\((.*)\)$/.exec(script);
      if (inspect) {
        calls.push('inspect');
        inspected.push(JSON.parse(inspect[1]));
        return INSPECTION as T;
      }
      throw new Error(`unexpected script: ${script.slice(0, 40)}`);
    },
    async resize(nextWidth, height) { width = nextWidth; readsSinceResize = 0; calls.push(`resize ${nextWidth}x${height}`); },
    async capture(maxEdge) {
      calls.push(`capture ${maxEdge}`);
      return { dataUrl: 'data:image/jpeg;base64,AAAA', width: 1109, height: 1568 };
    },
    consoleErrors: () => errors,
    close() { calls.push('close'); },
  };
  return { surface, calls, written, inspected };
}

function clock(): RenderTiming {
  let now = 0;
  return { mountBudgetMs: 1_000, quietMs: 400, pollMs: 0, now: () => (now += 100) };
}

const POSTER: ArtifactRenderRequest = {
  kind: 'poster',
  title: 'AI Day',
  content: 'export const size = "a4";\nexport default () => <p>Fine print</p>;',
  image: true,
  outline: false,
};

test('a render writes the capture page, waits for it to settle, fits the window to the canvas and captures it', async () => {
  const unsettled: State = { error: null, mounted: false, quietMs: 0, fontsLoaded: false };
  const { surface, calls, written, inspected } = fakeSurface({ states: [unsettled, { ...SETTLED, quietMs: 100 }, SETTLED] });

  const result = await renderArtifact(surface, POSTER, new AbortController().signal, clock());

  assert.deepEqual(calls, ['open 1280x1280', 'write', 'probe', 'resize 1240x1754', 'inspect', 'capture 1568']);
  assert.match(written[0], /data-cairnly-capture/);
  assert.match(written[0], /h\(Canvas, \{ width: size\.width, height: size\.height \}/);
  assert.deepEqual(inspected, [{ minFontPx: 18, outline: false }]);
  assert.equal(result.report.status, 'rendered');
  assert.deepEqual(result.report.size, { width: 1240, height: 1754 });
  assert.deepEqual(result.report.issues, INSPECTION.issues);
  assert.deepEqual(result.screenshot, { dataUrl: 'data:image/jpeg;base64,AAAA', width: 1109, height: 1568 });
});

test('one slide renders at full size; no image means no capture, and the outline is asked for', async () => {
  const { surface, calls, written, inspected } = fakeSurface({ drawn: { width: 1920, height: 1080, fixed: true } });

  const result = await renderArtifact(
    surface,
    { kind: 'slides', title: 'Deck', content: 'export default [() => <h1/>];', slide: 3, image: false, outline: true },
    new AbortController().signal,
    clock(),
  );

  assert.deepEqual(calls, ['open 1920x1080', 'write', 'probe', 'inspect']);
  assert.match(written[0], /const only = 3;/);
  assert.deepEqual(inspected, [{ minFontPx: 18, outline: true }]);
  assert.equal(result.screenshot, undefined);
});

test('pages keep the window width and grow to the page height, within a limit', async () => {
  const { surface, calls } = fakeSurface({ drawn: { width: 1280, height: 9000, fixed: false } });

  await renderArtifact(
    surface,
    { kind: 'react', title: 'App', content: 'export default () => <main/>;', width: 1440, image: true, outline: false },
    new AbortController().signal,
    clock(),
  );

  assert.deepEqual(calls.slice(0, 4), ['open 1440x800', 'write', 'probe', 'resize 1440x3000']);
});

test('an inline page is drawn with the reply bootstrap and measured across the reply widths', async () => {
  const { surface, calls, written, inspected } = fakeSurface({ drawn: { width: 760, height: 600, fixed: false } });

  const result = await renderArtifact(
    surface,
    { kind: 'inline', title: 'Preview', content: '<p>Rates</p>', image: true, outline: false, appearance: 'light' },
    new AbortController().signal,
    clock(),
  );

  // The inline bootstrap, in the light preview theme, on the chat background:
  // the window's own colour, which shows only where the page paints nothing.
  assert.match(written[0], /<style id="cairnly-inline-theme">:root\{color-scheme:light;/);
  assert.match(written[0], /window\.cairnly=Object\.freeze/);
  assert.doesNotMatch(written[0], /!important/);
  assert.deepEqual(calls, [
    'open 760x600 on #ffffff', 'write', 'probe',
    'resize 360x100', 'resize 480x100', 'resize 640x100', 'resize 760x100', 'resize 900x100',
    'resize 760x263', 'inspect', 'capture 1568',
  ]);
  // The probe reads text on a page that paints nothing against that colour, not white.
  assert.deepEqual(inspected, [{ minFontPx: 12, outline: false, backdrop: 'rgb(255, 255, 255)' }]);
  assert.equal(result.report.contentHeight, 263);
  assert.deepEqual(result.report.size, { width: 760, height: 263 });
  assert.deepEqual(result.report.heights, [[360, 556], [480, 417], [640, 313], [760, 263], [900, 222]]);
});

test('an inline page previewed at another width is measured there too', async () => {
  const { surface, calls } = fakeSurface();

  const result = await renderArtifact(
    surface,
    { kind: 'inline', title: 'Preview', content: '<p>Rates</p>', width: 1000, image: false, outline: false },
    new AbortController().signal,
    clock(),
  );

  assert.ok(calls.includes('resize 1000x100'));
  assert.equal(result.report.contentHeight, 200);
  // The reported widths stay the reply column's.
  assert.deepEqual(result.report.heights?.map(([width]) => width), [360, 480, 640, 760, 900]);
});

test('an inline page as tall as the first window is still put back at its width before the probe', async () => {
  const { surface, calls } = fakeSurface({ contentHeight: () => 600 });

  const result = await renderArtifact(
    surface,
    { kind: 'inline', title: 'Preview', content: '<p>Rates</p>', image: true, outline: false },
    new AbortController().signal,
    clock(),
  );

  // Measuring ended at 900px wide; the probe and the capture must not run there.
  const inspect = calls.indexOf('inspect');
  assert.equal(calls.slice(0, inspect).filter((call) => call.startsWith('resize')).at(-1), 'resize 760x600');
  assert.deepEqual(result.report.size, { width: 760, height: 600 });
});

test('a page that re-lays out a moment after a resize is measured once it has', async () => {
  const { surface } = fakeSurface({ lagReads: 3 });

  const result = await renderArtifact(
    surface,
    { kind: 'inline', title: 'Preview', content: '<canvas></canvas>', image: false, outline: false },
    new AbortController().signal,
    clock(),
  );

  // Each width's own height, not the previous width's.
  assert.deepEqual(result.report.heights, [[360, 556], [480, 417], [640, 313], [760, 263], [900, 222]]);
  assert.equal(result.report.contentHeight, 263);
});

test('a preview of a page that never stops moving still answers inside the desktop call', async () => {
  let frame = 0;
  // Never mounts quietly, and its height changes on every read.
  const restless: State = { error: null, mounted: true, quietMs: 0, fontsLoaded: true };
  const { surface, calls } = fakeSurface({ states: [restless], contentHeight: () => 300 + (frame += 1) });
  let now = 0;
  const realisticTiming: RenderTiming = { mountBudgetMs: 20_000, quietMs: 400, pollMs: 0, now: () => (now += 50) };

  const result = await renderArtifact(
    surface,
    { kind: 'inline', title: 'Preview', content: '<p>ticker</p>', width: 1000, image: true, outline: false },
    new AbortController().signal,
    realisticTiming,
  );

  // The runtime's desktop MCP client gives the call 30 s; leave room for the capture.
  assert.ok(result.report.elapsedMs < 26_000, `took ${result.report.elapsedMs} ms`);
  assert.ok(calls.includes('capture 1568'));
  assert.equal(result.report.heights?.length, 5);
});

test('a preview whose chart library takes 12 s to load still renders, measures and captures', async () => {
  const loading: State = { error: null, mounted: false, quietMs: 0, fontsLoaded: false };
  // About 20 state reads a second on this clock: mounted after roughly 12 s.
  const { surface, calls } = fakeSurface({ states: [...Array(240).fill(loading), SETTLED] });
  let now = 0;
  const realisticTiming: RenderTiming = { mountBudgetMs: 20_000, quietMs: 400, pollMs: 0, now: () => (now += 50) };

  const result = await renderArtifact(
    surface,
    { kind: 'inline', title: 'Preview', content: '<canvas></canvas>', image: true, outline: false },
    new AbortController().signal,
    realisticTiming,
  );

  assert.equal(result.report.status, 'rendered');
  assert.ok(calls.includes('capture 1568'));
  assert.equal(result.report.contentHeight, 263);
  assert.ok(result.report.elapsedMs < 26_000, `took ${result.report.elapsedMs} ms`);
});

test('a dark preview sits on the dark chat background, and the page keeps its own root paint', async () => {
  const { surface, calls, written, inspected } = fakeSurface();
  const ownBackground = '<style>html{background:var(--foreground);color:var(--background)}</style><p>Inverted</p>';

  await renderArtifact(
    surface,
    { kind: 'inline', title: 'Preview', content: ownBackground, image: false, outline: false, appearance: 'dark' },
    new AbortController().signal,
    clock(),
  );

  assert.equal(calls[0], 'open 760x600 on #0a0a0a');
  assert.ok(written[0].includes('html{background:var(--foreground);color:var(--background)}'));
  assert.doesNotMatch(written[0], /!important/);
  assert.equal((inspected[0] as { backdrop: string }).backdrop, 'rgb(10, 10, 10)');
});

test('an inline page that mounts only while it is being measured is a timeout, not stale heights', async () => {
  const loading: State = { error: null, mounted: false, quietMs: 0, fontsLoaded: false };
  // Past the 16 s mount wait (about 20 reads a second), then mounted mid-measurement.
  const { surface, calls } = fakeSurface({ states: [...Array(340).fill(loading), SETTLED] });
  let now = 0;
  const realisticTiming: RenderTiming = { mountBudgetMs: 20_000, quietMs: 400, pollMs: 0, now: () => (now += 50) };

  const result = await renderArtifact(
    surface,
    { kind: 'inline', title: 'Preview', content: '<canvas></canvas>', image: true, outline: false },
    new AbortController().signal,
    realisticTiming,
  );

  assert.equal(result.report.status, 'timeout');
  assert.ok(!calls.some((call) => call.startsWith('capture')));
});

test('a slide that mounts only after the wait is still a timeout, not a cropped render', async () => {
  const loading: State = { error: null, mounted: false, quietMs: 0, fontsLoaded: false };
  // Mounts after the wait has given up, before the final check.
  const { surface, calls } = fakeSurface({ states: [...Array(12).fill(loading), SETTLED], drawn: { width: 1280, height: 800, fixed: false } });

  const result = await renderArtifact(
    surface,
    { kind: 'slides', title: 'Deck', content: 'export default [() => <h1/>];', slide: 1, image: true, outline: false },
    new AbortController().signal,
    clock(),
  );

  assert.equal(result.report.status, 'timeout');
  assert.ok(!calls.some((call) => call.startsWith('capture')));
  // Artifacts open on the default white.
  assert.equal(calls[0], 'open 1920x1080');
});

test('an error box is reported with what the page logged, and still captured', async () => {
  const crashed: State = { ...SETTLED, error: 'This component crashed: TypeError: x is undefined' };
  const { surface, calls } = fakeSurface({ states: [crashed], errors: ['TypeError: x is undefined'] });

  const result = await renderArtifact(surface, POSTER, new AbortController().signal, clock());

  assert.equal(result.report.status, 'error');
  assert.equal(result.report.error, 'This component crashed: TypeError: x is undefined');
  assert.deepEqual(result.report.consoleErrors, ['TypeError: x is undefined']);
  assert.ok(calls.includes('capture 1568'));
});

test('an artifact that never mounts times out without a screenshot', async () => {
  const loading: State = { error: null, mounted: false, quietMs: 5_000, fontsLoaded: true };
  const { surface, calls } = fakeSurface({ states: [loading] });

  const result = await renderArtifact(surface, POSTER, new AbortController().signal, clock());

  assert.equal(result.report.status, 'timeout');
  assert.equal(result.screenshot, undefined);
  assert.ok(!calls.some((call) => call.startsWith('capture')));
});

test('a cancelled render stops', async () => {
  const controller = new AbortController();
  controller.abort();
  const { surface } = fakeSurface();

  await assert.rejects(renderArtifact(surface, POSTER, controller.signal, clock()), /cancelled/);
});

test('render requests are checked before anything is drawn', () => {
  assert.deepEqual(parseArtifactRenderRequest({ kind: 'react', title: '', content: 'x' }), {
    kind: 'react',
    title: 'Artifact',
    content: 'x',
    slide: undefined,
    width: undefined,
    image: true,
    outline: false,
    assets: undefined,
  });
  // Only `data:` URLs under `assets/…` paths reach the page.
  const withAssets = parseArtifactRenderRequest({
    kind: 'poster',
    title: 'P',
    content: 'x',
    assets: { 'assets/logo.png': 'data:image/png;base64,AA', '../secret.png': 'data:image/png;base64,AA', 'assets/remote.png': 'https://example.com/a.png' },
  });
  assert.deepEqual(withAssets.assets, { 'assets/logo.png': 'data:image/png;base64,AA' });
  assert.throws(() => parseArtifactRenderRequest({ kind: 'document', title: 'Doc', content: '# Hi' }), /Only html, react, slides, poster/);
  assert.throws(() => parseArtifactRenderRequest({ kind: 'slides', title: 'D', content: ' ' }), /empty/);
  assert.throws(() => parseArtifactRenderRequest({ kind: 'slides', title: 'D', content: 'x', slide: 0 }), /slide number/);
  assert.throws(() => parseArtifactRenderRequest({ kind: 'react', title: 'A', content: 'x', width: 100 }), /between 320 and 2560/);
  assert.equal(parseArtifactRenderRequest({ kind: 'inline', title: 'P', content: '<p/>', appearance: 'light' }).appearance, 'light');
  assert.throws(() => parseArtifactRenderRequest({ kind: 'inline', title: 'P', content: '<p/>', appearance: 'sepia' }), /light or dark/);
});

test('the desktop MCP router renders artifacts abortably for the calling chat', async () => {
  let seen: { request: unknown; signal: AbortSignal } | undefined;
  let finish: (value: unknown) => void = () => {};
  const router = new DesktopMcpToolRouter({
    browsers: {} as never,
    artifacts: {
      render: (request, signal) => {
        seen = { request, signal };
        return new Promise((resolve) => { finish = resolve as (value: unknown) => void; }) as never;
      },
    },
  });

  const call = router.call('artifact_render', { kind: 'poster', title: 'P', content: 'x', image: false }, { chatId: 'chat-1' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((seen?.request as { kind: string }).kind, 'poster');
  assert.equal(router.cancel({ chatId: 'chat-2' }), 0, 'another chat cannot cancel it');
  assert.equal(router.cancel({ chatId: 'chat-1' }), 1);
  assert.equal(seen?.signal.aborted, true);
  finish({ report: {} });
  await call;

  await assert.rejects(router.call('artifact_render', { kind: 'plan', content: 'x' }, {}), /Only html, react, slides, poster/);
});

test('an artifact render reaches the runtime as the report text, then the screenshot', () => {
  const report = { status: 'rendered', issues: [] };
  const data = Buffer.from('JPEG-ish').toString('base64');

  assert.deepEqual(desktopToolResult('artifact_render', { report, screenshot: { dataUrl: `data:image/jpeg;base64,${data}` } }), {
    content: [
      { type: 'text', text: JSON.stringify(report) },
      { type: 'image', data, mimeType: 'image/jpeg' },
    ],
  });
  assert.deepEqual(desktopToolResult('artifact_render', { report }), {
    content: [{ type: 'text', text: JSON.stringify(report) }],
  });
  assert.throws(() => desktopToolResult('artifact_render', { nothing: true }), /invalid payload/);
});
