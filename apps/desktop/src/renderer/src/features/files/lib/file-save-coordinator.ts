import type { WorkspaceFileWriteResult } from '@shared/fs-types';

export type FileSaveState =
  | { status: 'saved' }
  | { status: 'pending' }
  | { status: 'saving' }
  | { status: 'conflict'; currentRevision: string }
  | { status: 'error'; error: string };

type StateListener = () => void;

export interface FileSaveController {
  getState: () => FileSaveState;
  subscribe: (listener: StateListener) => () => void;
  flush: () => Promise<void>;
  retry: () => Promise<void>;
  overwriteConflict: () => Promise<void>;
  reset: (revision: string) => void;
  abandon: () => void;
  dispose: () => void;
}

export type FileSaveCoordinatorOptions<Content> = {
  initialRevision: string;
  initialContent?: Content;
  onAbandon?: () => void;
  persist: (content: Content, expectedRevision: string) => Promise<WorkspaceFileWriteResult>;
  onStateChange?: (state: FileSaveState) => void;
  onSaved: (result: Extract<WorkspaceFileWriteResult, { status: 'saved' }>, content: Content) => void;
  onUnsavedDispose?: (
    state: Extract<FileSaveState, { status: 'pending' | 'conflict' | 'error' }>,
  ) => void;
};

export class FileSaveCoordinator<Content = string> implements FileSaveController {
  private latestContent: Content | null = null;
  private latestVersion = 0;
  private confirmedVersion = 0;
  private confirmedRevision: string;
  private activeSave: Promise<void> | null = null;
  private activeSaveVersion = 0;
  private disposed = false;
  private conflictRevision: string | null = null;
  private state: FileSaveState = { status: 'saved' };
  private readonly listeners = new Set<StateListener>();
  private confirmedContent: Content | undefined;

  constructor(private readonly options: FileSaveCoordinatorOptions<Content>) {
    this.confirmedRevision = options.initialRevision;
    this.confirmedContent = options.initialContent;
  }

  getState = (): FileSaveState => this.state;

  subscribe = (listener: StateListener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  change(content: Content): void {
    if (this.disposed) return;
    this.latestContent = content;
    this.latestVersion += 1;
    if (this.conflictRevision) return;
    if (!this.activeSave && this.confirmedContent !== undefined && content === this.confirmedContent) {
      this.confirmedVersion = this.latestVersion;
      this.emit({ status: 'saved' });
      return;
    }
    // `saving` already communicates that the buffer is dirty. Do not push a
    // synchronous external-store update back into React while the editor is in its
    // input event; the completed write will publish `pending` if newer edits
    // still need another pass.
    if (this.state.status !== 'saving') this.emit({ status: 'pending' });
  }

  async flush(): Promise<void> {
    if (this.disposed) return;
    while (!this.conflictRevision && this.latestVersion !== this.confirmedVersion) {
      await this.persistLatest();
      if (this.state.status === 'error') return;
    }
  }

  async retry(): Promise<void> {
    if (this.conflictRevision || this.latestVersion === this.confirmedVersion) return;
    this.emit({ status: 'pending' });
    await this.persistLatest();
  }

  async overwriteConflict(): Promise<void> {
    if (!this.conflictRevision) return;
    this.confirmedRevision = this.conflictRevision;
    this.conflictRevision = null;
    this.emit({ status: 'pending' });
    await this.persistLatest();
  }

  reset(revision: string, content?: Content): void {
    this.latestContent = null;
    this.latestVersion = 0;
    this.confirmedVersion = 0;
    this.confirmedRevision = revision;
    this.confirmedContent = content;
    this.conflictRevision = null;
    this.emit({ status: 'saved' });
  }

  /** Mark the in-memory buffer as intentionally discarded before its view closes. */
  abandon(): void {
    if (this.disposed) return;
    this.latestContent = null;
    this.confirmedVersion = this.latestVersion;
    this.conflictRevision = null;
    this.options.onAbandon?.();
    this.emit({ status: 'saved' });
  }

  dispose(): void {
    this.disposed = true;
    const unresolvedState = this.state.status === 'conflict' || this.state.status === 'error'
      ? this.state
      : this.latestVersion !== this.confirmedVersion
        && (!this.activeSave || this.latestVersion > this.activeSaveVersion)
        ? { status: 'pending' as const }
        : null;
    if (unresolvedState) {
      this.options.onUnsavedDispose?.(unresolvedState);
    }
    this.listeners.clear();
  }

  private emit(state: FileSaveState): void {
    if (sameSaveState(this.state, state)) return;
    this.state = state;
    if (this.disposed) return;
    this.options.onStateChange?.(state);
    for (const listener of this.listeners) listener();
  }

  private async persistLatest(): Promise<void> {
    if (this.activeSave) return this.activeSave;
    if (
      this.conflictRevision ||
      this.latestVersion === this.confirmedVersion ||
      this.latestContent === null ||
      this.disposed
    ) {
      return;
    }

    const activeSave = this.performSave().finally(() => {
      if (this.activeSave === activeSave) this.activeSave = null;
      if (!this.activeSave) this.activeSaveVersion = 0;
    });
    this.activeSave = activeSave;
    return activeSave;
  }

  private async performSave(): Promise<void> {
    if (this.latestContent === null) return;
    this.emit({ status: 'saving' });
    const content = this.latestContent;
    const version = this.latestVersion;
    this.activeSaveVersion = version;
    try {
      const result = await this.options.persist(content, this.confirmedRevision);
      if (result.status === 'conflict') {
        this.conflictRevision = result.currentRevision;
        const state = { status: 'conflict', currentRevision: result.currentRevision } as const;
        this.emit(state);
        if (this.disposed) this.options.onUnsavedDispose?.(state);
        return;
      }

      this.confirmedRevision = result.revision;
      this.confirmedContent = content;
      this.confirmedVersion = this.latestContent === content ? this.latestVersion : version;
      this.options.onSaved(result, content);
      this.emit(
        this.confirmedVersion === this.latestVersion ? { status: 'saved' } : { status: 'pending' },
      );
    } catch (error) {
      const state = {
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
      } as const;
      this.emit(state);
      if (this.disposed) this.options.onUnsavedDispose?.(state);
    }
  }
}

function sameSaveState(left: FileSaveState, right: FileSaveState): boolean {
  if (left.status !== right.status) return false;
  if (left.status === 'conflict' && right.status === 'conflict') {
    return left.currentRevision === right.currentRevision;
  }
  if (left.status === 'error' && right.status === 'error') {
    return left.error === right.error;
  }
  return true;
}
