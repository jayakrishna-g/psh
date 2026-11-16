/**
 * Inline chip for a workspace file path, rendered as `@{path}` in a
 * distinct color. Same conventions as ComposerSkillNode: `getTextContent()`
 * returns the literal `@{path}` so the wire format preserves the token.
 */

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

export type SerializedComposerPathNode = Spread<
  { path: string },
  SerializedLexicalNode
>;

export class ComposerPathNode extends DecoratorNode<JSX.Element> {
  __path: string;

  static getType(): string {
    return 'composer-path';
  }

  static clone(node: ComposerPathNode): ComposerPathNode {
    return new ComposerPathNode(node.__path, node.__key);
  }

  constructor(path: string, key?: NodeKey) {
    super(key);
    this.__path = path;
  }

  createDOM(_config: EditorConfig): HTMLElement {
    const span = document.createElement('span');
    span.style.display = 'inline';
    return span;
  }

  updateDOM(): false {
    return false;
  }

  isInline(): boolean {
    return true;
  }

  isKeyboardSelectable(): boolean {
    return true;
  }

  getPath(): string {
    return this.getLatest().__path;
  }

  getTextContent(): string {
    return `@${this.__path}`;
  }

  exportJSON(): SerializedComposerPathNode {
    return {
      type: ComposerPathNode.getType(),
      version: 1,
      path: this.__path,
    };
  }

  static importJSON(serialized: SerializedComposerPathNode): ComposerPathNode {
    return $createComposerPathNode(serialized.path);
  }

  static importDOM(): DOMConversionMap | null {
    return null;
  }

  exportDOM(): DOMExportOutput {
    const span = document.createElement('span');
    span.textContent = `@${this.__path}`;
    return { element: span };
  }

  decorate(): JSX.Element {
    return <PathChip path={this.__path} />;
  }
}

function PathChip({ path }: { path: string }) {
  const basename = path.split('/').pop() || path;
  return (
    <span
      contentEditable={false}
      className="select-none font-medium text-primary"
      data-lexical-composer-path={path}
      title={path}
    >
      @{basename}
    </span>
  );
}

export function $createComposerPathNode(path: string): ComposerPathNode {
  return $applyNodeReplacement(new ComposerPathNode(path));
}

export function $isComposerPathNode(
  node: LexicalNode | null | undefined,
): node is ComposerPathNode {
  return node instanceof ComposerPathNode;
}
