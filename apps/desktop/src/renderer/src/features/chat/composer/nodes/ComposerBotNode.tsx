import type { JSX } from 'react';
import type {
  LexicalNode,
  NodeKey,
  SerializedLexicalNode,
  Spread,
} from 'lexical';
import { $applyNodeReplacement, DecoratorNode } from 'lexical';
import { BotMessageSquare } from 'lucide-react';

type SerializedComposerBotNode = Spread<
  { botId: string; name: string },
  SerializedLexicalNode
>;

/** Display a friendly name while sending the catalog's stable ID to Runtime. */
export class ComposerBotNode extends DecoratorNode<JSX.Element> {
  __botId: string;
  __name: string;
  static getType() {
    return 'composer-bot';
  }
  static clone(node: ComposerBotNode) {
    return new ComposerBotNode(node.__botId, node.__name, node.__key);
  }
  constructor(botId: string, name: string, key?: NodeKey) {
    super(key);
    this.__botId = botId;
    this.__name = name;
  }
  createDOM() {
    const element = document.createElement('span');
    element.style.display = 'inline';
    return element;
  }
  updateDOM() {
    return false;
  }
  isInline() {
    return true;
  }
  isKeyboardSelectable() {
    return true;
  }
  getTextContent() {
    return `@bot:${this.__botId}`;
  }
  exportJSON(): SerializedComposerBotNode {
    return {
      type: ComposerBotNode.getType(),
      version: 1,
      botId: this.__botId,
      name: this.__name,
    };
  }
  static importJSON(value: SerializedComposerBotNode) {
    return $createComposerBotNode(value.botId, value.name);
  }
  static importDOM() {
    return null;
  }
  exportDOM() {
    const element = document.createElement('span');
    element.textContent = this.getTextContent();
    return { element };
  }
  decorate(): JSX.Element {
    return (
      <span
        contentEditable={false}
        data-lexical-composer-bot={this.__botId}
        className="inline-flex select-none items-baseline gap-1 rounded-sm bg-accent px-1 font-medium text-accent-foreground"
        title={`@bot:${this.__botId}`}
      >
        <BotMessageSquare aria-hidden className="inline size-3 self-center" />@
        {this.__name}
      </span>
    );
  }
}

export function $createComposerBotNode(
  botId: string,
  name: string,
): ComposerBotNode {
  return $applyNodeReplacement(new ComposerBotNode(botId, name));
}

export function $isComposerBotNode(
  node: LexicalNode | null | undefined,
): node is ComposerBotNode {
  return node instanceof ComposerBotNode;
}
