import assert from 'node:assert/strict';
import test from 'node:test';

// A transcript of 100 px rows in a 200 px viewport, scrolled by the test.
const ROW = 100;
let rowCount = 4;
const viewport = {
  scrollTop: 0,
  clientHeight: 200,
  get scrollHeight() { return rowCount * ROW; },
  scrollTo({ top }: { top: number }) { this.scrollTop = Math.max(0, Math.min(top, rowCount * ROW - 200)); },
  getBoundingClientRect: () => ({ top: 0, bottom: 200 }),
  querySelector: () => rows,
  addEventListener() {}, removeEventListener() {}, setAttribute() {}, removeAttribute() {},
  contains: () => false,
};
const rows = {
  children: [],
  getBoundingClientRect: () => ({ top: -viewport.scrollTop, bottom: rowCount * ROW - viewport.scrollTop }),
};
const globals = globalThis as unknown as Record<string, unknown>;
globals.window ??= globalThis;
globals.requestAnimationFrame = (callback: (time: number) => void) => setTimeout(() => callback(performance.now()), 0);
globals.cancelAnimationFrame = (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle);
globals.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
globals.MutationObserver = class { observe() {} disconnect() {} };
globals.getComputedStyle = () => ({ paddingBottom: '0' });
globals.document = {
  getElementById: () => viewport,
  addEventListener() {}, removeEventListener() {}, getSelection: () => null, body: {}, documentElement: {},
};

const React = await import('react');
const { mount } = await import('./fixtures/hook-renderer.mts');
const { useTranscriptScroll } = await import('../src/renderer/src/features/chat/components/chat-shell/use-transcript-scroll.ts');

const frames = async () => {
  for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setTimeout(resolve, 2));
};

/** A virtualizer over the rows; `renderKeys` are its own keys, as TanStack's. */
function virtualizer(renderKeys: string[]) {
  const measurementsCache = renderKeys.map((key, index) => ({ index, key, start: index * ROW, size: ROW, end: (index + 1) * ROW }));
  return {
    measurementsCache,
    getVirtualItemForOffset: (offset: number) => measurementsCache[Math.min(measurementsCache.length - 1, Math.floor(offset / ROW))],
    takeSnapshot: () => [],
  };
}

test('paging earlier turns in keeps the reader on a reply that kept its streaming key', async () => {
  let scroll: { captureNow(): void } | null = null;
  function Transcript({ rowKeys, renderKeys }: { rowKeys: string[]; renderKeys: string[] }) {
    scroll = useTranscriptScroll({
      memoryKey: 'ws\u001fchat', viewportId: 'viewport', virtualizer: virtualizer(renderKeys) as never,
      rowKeys, lastUserKey: 'u2', userMessageCount: 2, isStreaming: false, ready: true, visible: true,
      // The reader was 50 px into reply a1.
      recalled: { position: { mode: 'free', anchorKey: 'a1', anchorOffset: 50, scrollTop: 150 }, measurements: [] },
    });
    return null;
  }
  // a1 was streamed here: its row keeps the streaming render key.
  const root = mount(React.createElement(Transcript, {
    rowKeys: ['u1', 'a1', 'u2', 'a2'], renderKeys: ['u1', 'stream-a1', 'u2', 'a2'],
  }));
  await frames();
  assert.equal(viewport.scrollTop, 150);

  // Two earlier rows page in above.
  scroll!.captureNow();
  rowCount = 6;
  root.update(React.createElement(Transcript, {
    rowKeys: ['u0', 'a0', 'u1', 'a1', 'u2', 'a2'], renderKeys: ['u0', 'a0', 'u1', 'stream-a1', 'u2', 'a2'],
  }));
  await frames();
  assert.equal(viewport.scrollTop, 350, 'still 50 px into a1, now two rows lower');
  root.unmount();
  await frames();
});

test('a page that lands while the pane is hidden keeps the position it parked', async () => {
  rowCount = 4;
  viewport.scrollTop = 0;
  viewport.clientHeight = 200;
  let scroll: { captureNow(): void } | null = null;
  function Transcript({ rowKeys, visible }: { rowKeys: string[]; visible: boolean }) {
    scroll = useTranscriptScroll({
      memoryKey: 'ws\u001fhidden', viewportId: 'viewport', virtualizer: virtualizer(rowKeys) as never,
      rowKeys, lastUserKey: 'u2', userMessageCount: 2, isStreaming: false, ready: true, visible,
      recalled: { position: { mode: 'free', anchorKey: 'a1', anchorOffset: 50, scrollTop: 150 }, measurements: [] },
    });
    return null;
  }
  const root = mount(React.createElement(Transcript, { rowKeys: ['u1', 'a1', 'u2', 'a2'], visible: true }));
  await frames();
  assert.equal(viewport.scrollTop, 150);

  // Another dock tab is shown: this pane parks its place and loses its layout.
  root.update(React.createElement(Transcript, { rowKeys: ['u1', 'a1', 'u2', 'a2'], visible: false }));
  await frames();
  viewport.clientHeight = 0;
  viewport.scrollTop = 0;

  // A page requested before it was hidden lands now.
  scroll!.captureNow();
  rowCount = 6;
  root.update(React.createElement(Transcript, { rowKeys: ['u0', 'a0', 'u1', 'a1', 'u2', 'a2'], visible: false }));
  await frames();

  // Shown again: back on a1, two rows lower.
  viewport.clientHeight = 200;
  root.update(React.createElement(Transcript, { rowKeys: ['u0', 'a0', 'u1', 'a1', 'u2', 'a2'], visible: true }));
  await frames();
  assert.equal(viewport.scrollTop, 350);
  root.unmount();
  await frames();
});
