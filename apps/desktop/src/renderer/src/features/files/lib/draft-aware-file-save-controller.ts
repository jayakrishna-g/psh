import {
  type FileSaveController,
  type FileSaveState,
} from './file-save-coordinator';

type StateListener = () => void;

const DRAFT_PENDING_STATE = { status: 'pending' } as const satisfies FileSaveState;

/**
 * Makes an editor-local draft visible to the file tab before the editor
 * commits it to its backing model. This closes the gap where a focused cell
 * input could be disposed by Cmd/Ctrl+W while the underlying save coordinator
 * still reported `saved`.
 */
export class DraftAwareFileSaveController implements FileSaveController {
  private draftCommit: (() => void) | null = null;
  private readonly listeners = new Set<StateListener>();
  private readonly unsubscribeInner: () => void;

  constructor(private readonly inner: FileSaveController) {
    this.unsubscribeInner = inner.subscribe(() => this.notify());
  }

  getState = (): FileSaveState => {
    const state = this.inner.getState();
    return this.draftCommit && state.status === 'saved' ? DRAFT_PENDING_STATE : state;
  };

  subscribe = (listener: StateListener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  stageDraft(commit: () => void): void {
    const hadDraft = this.draftCommit !== null;
    this.draftCommit = commit;
    if (!hadDraft) this.notify();
  }

  cancelDraft(): void {
    if (!this.draftCommit) return;
    this.draftCommit = null;
    this.notify();
  }

  flush = async (): Promise<void> => {
    this.commitDraft();
    await this.inner.flush();
  };

  retry = async (): Promise<void> => {
    this.commitDraft();
    await this.inner.retry();
  };

  overwriteConflict = async (): Promise<void> => {
    this.commitDraft();
    await this.inner.overwriteConflict();
  };

  reset = (revision: string): void => {
    this.cancelDraft();
    this.inner.reset(revision);
  };

  abandon = (): void => {
    this.cancelDraft();
    this.inner.abandon();
  };

  dispose = (): void => {
    // Commit only to the in-memory coordinator so its existing disposal path
    // reports the unresolved edit. Disposal never persists a buffer.
    this.commitDraft();
    this.unsubscribeInner();
    this.inner.dispose();
    this.listeners.clear();
  };

  private commitDraft(): void {
    const commit = this.draftCommit;
    if (!commit) return;
    this.draftCommit = null;
    commit();
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}
