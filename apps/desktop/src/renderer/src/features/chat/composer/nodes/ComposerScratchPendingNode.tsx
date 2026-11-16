import type { JSX } from 'react';
import type {
  DOMConversionMap,
  DOMExportOutput,
  EditorConfig,
  LexicalNode,
  NodeKey,
  SerializedLexicalNode,
  Spread,
} from 'lexical';
import { $applyNodeReplacement, DecoratorNode } from 'lexical';

export type SerializedComposerScratchPendingNode = Spread<
  {
    uploadId: string;
    displayName: string;
  },
  SerializedLexicalNode
>;

const SCRATCH_UPLOAD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{7,99}$/;

function safePendingDisplayName(displayName: string): string {
  return displayName.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 255) || 'Upload';
}

/**
 * Ephemeral insertion anchor for an asynchronous local Scratchpad upload.
 *
 * The node deliberately contributes no prompt text. It is serialized only so
 * surrounding draft content remains structurally valid during an in-flight
 * upload; imported nodes are marked as restored and removed by the Scratchpad
 * bridge because browser `Blob` bytes cannot be resumed after renderer
 * restart.
 */
export class ComposerScratchPendingNode extends DecoratorNode<JSX.Element> {
  __uploadId: string;
  __displayName: string;
  __restored: boolean;

  static getType(): string {
    return 'composer-scratch-pending';
  }

  static clone(node: ComposerScratchPendingNode): ComposerScratchPendingNode {
    return new ComposerScratchPendingNode(
      node.__uploadId,
      node.__displayName,
      node.__restored,
      node.__key,
    );
  }

  constructor(uploadId: string, displayName: string, restored = false, key?: NodeKey) {
    super(key);
    this.__uploadId = uploadId;
    this.__displayName = safePendingDisplayName(displayName);
    this.__restored = restored;
  }

  createDOM(_config: EditorConfig): HTMLElement {
    const span = document.createElement('span');
    span.style.display = 'none';
    return span;
  }

  updateDOM(): false {
    return false;
  }

  isInline(): boolean {
    return true;
  }

  isKeyboardSelectable(): boolean {
    return false;
  }

  getUploadId(): string {
    return this.getLatest().__uploadId;
  }

  isRestored(): boolean {
    return this.getLatest().__restored;
  }

  getTextContent(): string {
    return '';
  }

  exportJSON(): SerializedComposerScratchPendingNode {
    return {
      type: ComposerScratchPendingNode.getType(),
      version: 1,
      uploadId: this.__uploadId,
      displayName: this.__displayName,
    };
  }

  static importJSON(
    serialized: SerializedComposerScratchPendingNode,
  ): ComposerScratchPendingNode {
    if (
      typeof serialized.uploadId !== 'string'
      || !SCRATCH_UPLOAD_ID_PATTERN.test(serialized.uploadId)
      || typeof serialized.displayName !== 'string'
      || serialized.displayName.length === 0
      || serialized.displayName.length > 255
    ) {
      throw new Error('Invalid persisted Scratchpad upload placeholder.');
    }
    return $createComposerScratchPendingNode(
      serialized.uploadId,
      serialized.displayName,
      true,
    );
  }

  static importDOM(): DOMConversionMap | null {
    return null;
  }

  exportDOM(): DOMExportOutput {
    return { element: document.createTextNode('') };
  }

  decorate(): JSX.Element {
    return (
      <span
        contentEditable={false}
        className="hidden"
        data-lexical-composer-scratch-pending={this.__uploadId}
        aria-hidden
      />
    );
  }
}

export function $createComposerScratchPendingNode(
  uploadId: string,
  displayName: string,
  restored = false,
): ComposerScratchPendingNode {
  return $applyNodeReplacement(
    new ComposerScratchPendingNode(uploadId, displayName, restored),
  );
}

export function $isComposerScratchPendingNode(
  node: LexicalNode | null | undefined,
): node is ComposerScratchPendingNode {
  return node instanceof ComposerScratchPendingNode;
}
