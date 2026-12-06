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
import {
  isScratchDraftId,
  isScratchRefPart,
  type ScratchRefPart,
} from 'cairnly-runtime-bindings/scratchpad';

export type ComposerScratchReference = {
  draftId: string;
  ref: ScratchRefPart;
};

export type SerializedComposerScratchRefNode = Spread<
  {
    draftId: string;
    scratchRef: ScratchRefPart;
  },
  SerializedLexicalNode
>;

const SCRATCH_TOKEN_BOUNDARY_CHARACTER = /[A-Za-z0-9_-]/;

export class ComposerScratchRefNode extends DecoratorNode<JSX.Element> {
  __reference: ComposerScratchReference;

  static getType(): string {
    return 'composer-scratch-ref';
  }

  static clone(node: ComposerScratchRefNode): ComposerScratchRefNode {
    return new ComposerScratchRefNode(node.__reference, node.__key);
  }

  constructor(reference: ComposerScratchReference, key?: NodeKey) {
    super(key);
    this.__reference = reference;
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
    return false;
  }

  getReference(): ComposerScratchReference {
    return this.getLatest().__reference;
  }

  getTextContent(): string {
    const latest = this.getLatest();
    const previousSibling = latest.getPreviousSibling();
    const previousCharacter = previousSibling instanceof ComposerScratchRefNode
      ? undefined
      : previousSibling?.getTextContent().at(-1);
    const nextSibling = latest.getNextSibling();
    const nextCharacter = nextSibling instanceof ComposerScratchRefNode
      ? undefined
      : nextSibling?.getTextContent().at(0);
    // The normal insertion path owns an adjacent whitespace TextNode so the
    // caret can continue after this hidden node. Lexical can later replace or
    // let the user delete either separator. Supply boundaries in the wire text
    // only when adjacent text would otherwise extend the URL-safe ref_id. A
    // preceding Scratch node supplies its own trailing boundary.
    const leadingSeparator = previousCharacter
      && SCRATCH_TOKEN_BOUNDARY_CHARACTER.test(previousCharacter)
      ? ' '
      : '';
    const trailingSeparator = nextSibling instanceof ComposerScratchRefNode
      || (nextCharacter && SCRATCH_TOKEN_BOUNDARY_CHARACTER.test(nextCharacter))
      ? ' '
      : '';
    return `${leadingSeparator}${latest.__reference.ref.token}${trailingSeparator}`;
  }

  exportJSON(): SerializedComposerScratchRefNode {
    return {
      type: ComposerScratchRefNode.getType(),
      version: 1,
      draftId: this.__reference.draftId,
      scratchRef: this.__reference.ref,
    };
  }

  static importJSON(serialized: SerializedComposerScratchRefNode): ComposerScratchRefNode {
    if (!isScratchDraftId(serialized.draftId) || !isScratchRefPart(serialized.scratchRef)) {
      throw new Error('Invalid persisted Scratchpad reference.');
    }
    return $createComposerScratchRefNode({
      draftId: serialized.draftId,
      ref: serialized.scratchRef,
    });
  }

  static importDOM(): DOMConversionMap | null {
    return null;
  }

  exportDOM(): DOMExportOutput {
    const span = document.createElement('span');
    span.textContent = this.__reference.ref.token;
    return { element: span };
  }

  decorate(): JSX.Element {
    return (
      <span
        className="hidden"
        contentEditable={false}
        data-lexical-composer-scratch-ref={this.__reference.ref.token}
        aria-hidden
      />
    );
  }
}

export function $createComposerScratchRefNode(
  reference: ComposerScratchReference,
): ComposerScratchRefNode {
  return $applyNodeReplacement(new ComposerScratchRefNode(reference));
}

export function $isComposerScratchRefNode(
  node: LexicalNode | null | undefined,
): node is ComposerScratchRefNode {
  return node instanceof ComposerScratchRefNode;
}
