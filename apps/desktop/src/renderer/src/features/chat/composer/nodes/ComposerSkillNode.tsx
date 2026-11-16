/**
 * Inline chip for an installed skill, rendered as `/{name}` in primary color.
 *
 * Serialization: `getTextContent()` returns the literal `/{name}` so that
 * `$getRoot().getTextContent()` produces the wire-format string we send to
 * the runtime. The model interprets the slash via `SkillsToolset`'s
 * system-prompt advertisement and calls `read_skill_md` if needed.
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

export type SerializedComposerSkillNode = Spread<
  { name: string },
  SerializedLexicalNode
>;

export class ComposerSkillNode extends DecoratorNode<JSX.Element> {
  __name: string;

  static getType(): string {
    return 'composer-skill';
  }

  static clone(node: ComposerSkillNode): ComposerSkillNode {
    return new ComposerSkillNode(node.__name, node.__key);
  }

  constructor(name: string, key?: NodeKey) {
    super(key);
    this.__name = name;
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

  getTextContent(): string {
    return `/${this.__name}`;
  }

  exportJSON(): SerializedComposerSkillNode {
    return {
      type: ComposerSkillNode.getType(),
      version: 1,
      name: this.__name,
    };
  }

  static importJSON(serialized: SerializedComposerSkillNode): ComposerSkillNode {
    return $createComposerSkillNode(serialized.name);
  }

  static importDOM(): DOMConversionMap | null {
    return null;
  }

  exportDOM(): DOMExportOutput {
    const span = document.createElement('span');
    span.textContent = `/${this.__name}`;
    return { element: span };
  }

  decorate(): JSX.Element {
    return <SkillChip name={this.__name} />;
  }
}

function SkillChip({ name }: { name: string }) {
  return (
    <span
      contentEditable={false}
      className="text-primary font-medium select-none"
      data-lexical-composer-skill={name}
    >
      /{name}
    </span>
  );
}

export function $createComposerSkillNode(name: string): ComposerSkillNode {
  return $applyNodeReplacement(new ComposerSkillNode(name));
}

export function $isComposerSkillNode(
  node: LexicalNode | null | undefined,
): node is ComposerSkillNode {
  return node instanceof ComposerSkillNode;
}
