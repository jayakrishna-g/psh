import {
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $isRootNode,
  $isTextNode,
  type EditorState,
  type LexicalNode,
  type PointType,
  type UpdateListenerPayload,
} from 'lexical';

export const HISTORY_NAVIGATION_UPDATE_TAG = 'history-navigation';

export type HistoryNavigationDirection = 'up' | 'down';

export type HistoryNavigationAction =
  | { type: 'none'; cursor: number | null }
  | { type: 'show-history'; cursor: number; historyIndex: number }
  | { type: 'restore-draft'; cursor: null };

export type HistoryNavigationContext = {
  atBoundary: boolean;
  draftEmpty: boolean;
};

export function resolveHistoryNavigation({
  direction,
  cursor,
  historyLength,
  atBoundary,
  draftEmpty,
}: {
  direction: HistoryNavigationDirection;
  cursor: number | null;
  historyLength: number;
  atBoundary: boolean;
  draftEmpty: boolean;
}): HistoryNavigationAction {
  if (
    !atBoundary ||
    historyLength === 0 ||
    (cursor === null && !draftEmpty)
  ) {
    return { type: 'none', cursor };
  }

  if (direction === 'up') {
    const historyIndex = cursor === null ? historyLength - 1 : cursor - 1;
    if (historyIndex < 0) return { type: 'none', cursor };
    return { type: 'show-history', cursor: historyIndex, historyIndex };
  }

  if (cursor === null) return { type: 'none', cursor };
  if (cursor < historyLength - 1) {
    const historyIndex = cursor + 1;
    return { type: 'show-history', cursor: historyIndex, historyIndex };
  }
  return { type: 'restore-draft', cursor: null };
}

export function readHistoryNavigationContext(
  editorState: EditorState,
  direction: HistoryNavigationDirection,
): HistoryNavigationContext | null {
  let context: HistoryNavigationContext | null = null;
  editorState.read(() => {
    const selection = $getSelection();
    if (!$isRangeSelection(selection) || !selection.isCollapsed()) return;
    context = {
      atBoundary: isPointAtDocumentBoundary(selection.anchor, direction),
      draftEmpty: $getRoot().getTextContentSize() === 0,
    };
  });
  return context;
}

export function shouldResetHistoryNavigation({
  dirtyElements,
  dirtyLeaves,
  tags,
}: Pick<
  UpdateListenerPayload,
  'dirtyElements' | 'dirtyLeaves' | 'tags'
>): boolean {
  return (
    !tags.has(HISTORY_NAVIGATION_UPDATE_TAG) &&
    (dirtyElements.size > 0 || dirtyLeaves.size > 0)
  );
}

function isPointAtDocumentBoundary(
  point: PointType,
  direction: HistoryNavigationDirection,
): boolean {
  const node = point.getNode();
  let localBoundary = 0;
  if (direction === 'down') {
    // A text point always sits on a TextNode and an element point on an
    // ElementNode, so the node's own kind is what picks the boundary.
    localBoundary = $isTextNode(node)
      ? node.getTextContentSize()
      : node.getChildrenSize();
  }
  if (point.offset !== localBoundary) return false;

  let current: LexicalNode | null = node;
  while (current && !$isRootNode(current)) {
    const sibling =
      direction === 'up'
        ? current.getPreviousSibling()
        : current.getNextSibling();
    if (sibling) return false;
    current = current.getParent();
  }
  return current !== null;
}
