// A React renderer with no host output: enough to run hooks' state and
// effects in node tests. Each update renders and commits synchronously.
import type { ReactNode } from 'react';
import Reconciler from 'react-reconciler';
import { DefaultEventPriority, NoEventPriority } from 'react-reconciler/constants';

let updatePriority: number = NoEventPriority;

const hostConfig: Record<string, unknown> = {
  supportsMutation: true,
  supportsPersistence: false,
  supportsHydration: false,
  supportsMicrotasks: true,
  supportsResources: false,
  supportsSingletons: false,
  supportsTestSelectors: false,
  isPrimaryRenderer: false,
  warnsIfNotActing: false,
  noTimeout: -1,
  NotPendingTransition: null,
  HostTransitionContext: { $$typeof: Symbol.for('react.context'), _currentValue: null, _currentValue2: null, _threadCount: 0 },
  scheduleTimeout: setTimeout,
  cancelTimeout: clearTimeout,
  scheduleMicrotask: queueMicrotask,
  createInstance: () => ({}),
  createTextInstance: () => ({}),
  getRootHostContext: () => ({}),
  getChildHostContext: () => ({}),
  getPublicInstance: (instance: unknown) => instance,
  finalizeInitialChildren: () => false,
  shouldSetTextContent: () => false,
  prepareForCommit: () => null,
  getCurrentUpdatePriority: () => updatePriority,
  setCurrentUpdatePriority: (priority: number) => { updatePriority = priority; },
  resolveUpdatePriority: () => updatePriority || DefaultEventPriority,
  resolveEventType: () => null,
  resolveEventTimeStamp: () => -1.1,
  shouldAttemptEagerTransition: () => false,
  maySuspendCommit: () => false,
  maySuspendCommitOnUpdate: () => false,
  maySuspendCommitInSyncRender: () => false,
  mayResourceSuspendCommit: () => false,
  preloadInstance: () => true,
  waitForCommitToBeReady: () => null,
  getInstanceFromNode: () => null,
  getInstanceFromScope: () => null,
};

// Every other host method (appending, removing, committing updates) does nothing.
const renderer = Reconciler(new Proxy(hostConfig, {
  get: (target, key) => (key in target ? target[key as string] : typeof key === 'string' ? () => null : undefined),
  has: () => true,
}) as never);

const LEGACY_ROOT = 0;

export type MountedHooks = {
  update(element: ReactNode): void;
  unmount(): void;
};

export function mount(element: ReactNode): MountedHooks {
  const root = renderer.createContainer({}, LEGACY_ROOT, null, false, null, '', console.error, console.error, console.error, null);
  const update = (next: ReactNode) => {
    renderer.updateContainerSync(next, root, null, null);
    renderer.flushSyncWork();
  };
  update(element);
  return { update, unmount: () => update(null) };
}
