import type { editor } from 'monaco-editor';
import {
  FileSaveCoordinator,
  type FileSaveCoordinatorOptions,
} from './file-save-coordinator';

/** Logical identity survives reconnects and tunnel-port changes. LSP adapters map
 * this URI to the owning Runtime's file URI; views never use absolute disk paths. */
export function editorDocumentUri(workspaceId: string, path: string): string {
  return `cairnly-workspace://${encodeURIComponent(workspaceId)}/${path.split('/').map(encodeURIComponent).join('/')}`;
}

export class EditorDocument {
  readonly coordinator: FileSaveCoordinator;
  readonly uri: string;
  model: editor.ITextModel | null = null;
  private content: string;
  private savedContent: string;
  private modelSubscription: { dispose(): void } | null = null;
  private resetting = false;
  readonly savedListeners = new Set<
    FileSaveCoordinatorOptions<string>['onSaved']
  >();

  constructor(
    readonly workspaceId: string,
    readonly path: string,
    options: FileSaveCoordinatorOptions<string> & { initialContent: string },
  ) {
    this.uri = editorDocumentUri(workspaceId, path);
    this.content = options.initialContent;
    this.savedContent = options.initialContent;
    this.coordinator = new FileSaveCoordinator({
      ...options,
      onSaved: (result, content) => {
        this.savedContent = content;
        for (const listener of this.savedListeners) listener(result, content);
      },
      onAbandon: () => {
        this.resetting = true;
        try {
          this.content = this.savedContent;
          this.model?.setValue(this.savedContent);
        } finally {
          this.resetting = false;
        }
      },
    });
  }

  getContent(): string {
    // Preserve UTF-8 BOM and the model's detected line endings when saving.
    return this.model?.getValue(undefined, true) ?? this.content;
  }

  attachModel(model: editor.ITextModel): void {
    if (this.model) return;
    this.model = model;
    this.modelSubscription = model.onDidChangeContent(() => {
      if (!this.resetting) this.coordinator.change(this.getContent());
    });
  }

  reset(revision: string, content: string): void {
    this.resetting = true;
    try {
      this.content = content;
      this.savedContent = content;
      this.model?.setValue(content);
      this.coordinator.reset(revision, content);
    } finally {
      this.resetting = false;
    }
  }

  dispose(): void {
    // A docked view can render once more between effect cleanup and reacquiring
    // its document. Keep a snapshot and detach the disposed Monaco handle.
    this.content = this.getContent();
    this.modelSubscription?.dispose();
    this.modelSubscription = null;
    this.model?.dispose();
    this.model = null;
    this.coordinator.dispose();
  }
}

const documents = new Map<
  string,
  { document: EditorDocument; owners: number }
>();

export function acquireEditorDocument(
  workspaceId: string,
  path: string,
  options: FileSaveCoordinatorOptions<string> & { initialContent: string },
): { document: EditorDocument; release(): void } {
  const key = editorDocumentUri(workspaceId, path);
  let entry = documents.get(key);
  if (!entry) {
    entry = {
      document: new EditorDocument(workspaceId, path, options),
      owners: 0,
    };
    documents.set(key, entry);
  }
  entry.owners += 1;
  entry.document.savedListeners.add(options.onSaved);
  const acquired = entry;
  let released = false;
  return {
    document: entry.document,
    release() {
      if (released) return;
      released = true;
      acquired.document.savedListeners.delete(options.onSaved);
      acquired.owners -= 1;
      // React effect replay/remount can reacquire the same model and undo stack.
      queueMicrotask(() => {
        if (
          acquired.owners ||
          acquired.document.coordinator.getState().status !== 'saved'
        )
          return;
        acquired.document.dispose();
        documents.delete(key);
      });
    },
  };
}

export async function saveAllEditorDocuments(
  workspaceId?: string,
): Promise<void> {
  await Promise.all(
    [...documents.values()]
      .filter(
        ({ document }) => !workspaceId || document.workspaceId === workspaceId,
      )
      .map(({ document }) => document.coordinator.flush()),
  );
  if (
    [...documents.values()].some(
      ({ document }) =>
        (!workspaceId || document.workspaceId === workspaceId) &&
        document.coordinator.getState().status !== 'saved',
    )
  ) {
    throw new Error(
      'Some files could not be saved. Resolve their conflicts or reconnect the Runtime.',
    );
  }
}

export function hasUnsavedEditorDocuments(): boolean {
  return [...documents.values()].some(
    ({ document }) => document.coordinator.getState().status !== 'saved',
  );
}
