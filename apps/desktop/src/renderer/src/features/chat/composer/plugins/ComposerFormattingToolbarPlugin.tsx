import {
  useCallback,
  useEffect,
  useState,
  type MouseEvent,
  type ReactElement,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import {
  $createParagraphNode,
  $getSelection,
  $isRangeSelection,
  CAN_REDO_COMMAND,
  CAN_UNDO_COMMAND,
  COMMAND_PRIORITY_LOW,
  REDO_COMMAND,
  SELECTION_CHANGE_COMMAND,
  UNDO_COMMAND,
  type LexicalEditor,
} from 'lexical';
import { $setBlocksType } from '@lexical/selection';
import { $createCodeNode, $isCodeNode } from '@lexical/code-core';
import {
  INSERT_ORDERED_LIST_COMMAND,
  INSERT_UNORDERED_LIST_COMMAND,
  REMOVE_LIST_COMMAND,
  $isListNode,
} from '@lexical/list';
import {
  $createHeadingNode,
  $isHeadingNode,
  type HeadingTagType,
} from '@lexical/rich-text';
import { mergeRegister } from '@lexical/utils';
import {
  Heading1,
  Heading2,
  Heading3,
  List as ListIcon,
  ListOrdered,
  Pilcrow,
  Redo2,
  SquareCode,
  Undo2,
} from 'lucide-react';

import { Button } from '@/ui/button';
import { Toggle } from '@/ui/toggle';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ui/tooltip';

type ComposerBlockType = 'paragraph' | 'code' | Extract<HeadingTagType, 'h1' | 'h2' | 'h3'>;
type ComposerListType = 'bullet' | 'number';

export function applyComposerBlockFormat(
  editor: LexicalEditor,
  blockType: ComposerBlockType,
) {
  // Heading/list styles are mutually exclusive in the composer's Markdown
  // contract. Removing a list first also turns list items back into blocks.
  editor.dispatchCommand(REMOVE_LIST_COMMAND, undefined);
  editor.update(() => {
    const selection = $getSelection();
    if (!$isRangeSelection(selection)) return;
    $setBlocksType(
      selection,
      () => blockType === 'paragraph'
        ? $createParagraphNode()
        : blockType === 'code'
          ? $createCodeNode()
          : $createHeadingNode(blockType),
    );
  }, { discrete: true });
}

export function applyComposerListFormat(
  editor: LexicalEditor,
  listType: ComposerListType | null,
) {
  if (listType === 'bullet') {
    editor.dispatchCommand(INSERT_UNORDERED_LIST_COMMAND, undefined);
  } else if (listType === 'number') {
    editor.dispatchCommand(INSERT_ORDERED_LIST_COMMAND, undefined);
  } else {
    editor.dispatchCommand(REMOVE_LIST_COMMAND, undefined);
  }
}

function preserveEditorSelection(event: MouseEvent<HTMLElement>) {
  event.preventDefault();
}

function ActionTooltip({
  label,
  children,
}: {
  label: string;
  children: ReactElement;
}) {
  return (
    <Tooltip>
      <TooltipTrigger render={children} />
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

export function ComposerFormattingToolbarPlugin({
  container,
}: {
  container: HTMLElement;
}) {
  const { t } = useTranslation('chat');
  const [editor] = useLexicalComposerContext();
  const [blockType, setBlockType] = useState<ComposerBlockType>('paragraph');
  const [listType, setListType] = useState<ComposerListType | null>(null);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);

  const updateToolbar = useCallback(() => {
    const selection = $getSelection();
    if (!$isRangeSelection(selection)) return;

    const topLevelElement = selection.anchor.getNode().getTopLevelElement();
    if ($isCodeNode(topLevelElement)) {
      setBlockType('code');
    } else if ($isHeadingNode(topLevelElement)) {
      const tag = topLevelElement.getTag();
      setBlockType(tag === 'h1' || tag === 'h2' || tag === 'h3' ? tag : 'paragraph');
    } else {
      setBlockType('paragraph');
    }

    if ($isListNode(topLevelElement)) {
      const activeListType = topLevelElement.getListType();
      setListType(activeListType === 'bullet' || activeListType === 'number'
        ? activeListType
        : null);
    } else {
      setListType(null);
    }
  }, []);

  useEffect(() => {
    editor.getEditorState().read(updateToolbar);
    return mergeRegister(
      editor.registerUpdateListener(({ editorState }) => {
        editorState.read(updateToolbar);
      }),
      editor.registerCommand(
        SELECTION_CHANGE_COMMAND,
        () => {
          updateToolbar();
          return false;
        },
        COMMAND_PRIORITY_LOW,
      ),
      editor.registerCommand(
        CAN_UNDO_COMMAND,
        (value) => {
          setCanUndo(value);
          return false;
        },
        COMMAND_PRIORITY_LOW,
      ),
      editor.registerCommand(
        CAN_REDO_COMMAND,
        (value) => {
          setCanRedo(value);
          return false;
        },
        COMMAND_PRIORITY_LOW,
      ),
    );
  }, [editor, updateToolbar]);

  const handleBlockTypeChange = useCallback((value: ComposerBlockType) => {
    applyComposerBlockFormat(editor, value);
    editor.focus();
  }, [editor]);

  const handleListTypeChange = useCallback((value: ComposerListType | null) => {
    applyComposerListFormat(editor, value);
    editor.focus();
  }, [editor]);

  return createPortal(
    <div
      className="flex w-full items-center gap-1 overflow-x-auto"
      role="toolbar"
      aria-label={t('composer_formatting_toolbar')}
      data-composer-formatting-toolbar
    >
      <ActionTooltip label={t('undo')}>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={!canUndo}
          aria-label={t('undo')}
          onMouseDown={preserveEditorSelection}
          onClick={() => {
            editor.dispatchCommand(UNDO_COMMAND, undefined);
            editor.focus();
          }}
        >
          <Undo2 data-icon="inline-start" aria-hidden />
        </Button>
      </ActionTooltip>
      <ActionTooltip label={t('redo')}>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={!canRedo}
          aria-label={t('redo')}
          onMouseDown={preserveEditorSelection}
          onClick={() => {
            editor.dispatchCommand(REDO_COMMAND, undefined);
            editor.focus();
          }}
        >
          <Redo2 data-icon="inline-start" aria-hidden />
        </Button>
      </ActionTooltip>

      <ActionTooltip label={t('composer_format_paragraph')}>
        <Toggle
          pressed={blockType === 'paragraph'}
          onPressedChange={(pressed) => pressed && handleBlockTypeChange('paragraph')}
          aria-label={t('composer_format_paragraph')}
          onMouseDown={preserveEditorSelection}
          size="sm"
          variant="toolbar"
        >
          <Pilcrow data-icon="inline-start" aria-hidden />
        </Toggle>
      </ActionTooltip>
      <ActionTooltip label={t('composer_format_heading_1')}>
        <Toggle
          pressed={blockType === 'h1'}
          onPressedChange={(pressed) => pressed && handleBlockTypeChange('h1')}
          aria-label={t('composer_format_heading_1')}
          onMouseDown={preserveEditorSelection}
          size="sm"
          variant="toolbar"
        >
          <Heading1 data-icon="inline-start" aria-hidden />
        </Toggle>
      </ActionTooltip>
      <ActionTooltip label={t('composer_format_heading_2')}>
        <Toggle
          pressed={blockType === 'h2'}
          onPressedChange={(pressed) => pressed && handleBlockTypeChange('h2')}
          aria-label={t('composer_format_heading_2')}
          onMouseDown={preserveEditorSelection}
          size="sm"
          variant="toolbar"
        >
          <Heading2 data-icon="inline-start" aria-hidden />
        </Toggle>
      </ActionTooltip>
      <ActionTooltip label={t('composer_format_heading_3')}>
        <Toggle
          pressed={blockType === 'h3'}
          onPressedChange={(pressed) => pressed && handleBlockTypeChange('h3')}
          aria-label={t('composer_format_heading_3')}
          onMouseDown={preserveEditorSelection}
          size="sm"
          variant="toolbar"
        >
          <Heading3 data-icon="inline-start" aria-hidden />
        </Toggle>
      </ActionTooltip>
      <ActionTooltip label={t('composer_format_code_block')}>
        <Toggle
          pressed={blockType === 'code'}
          onPressedChange={(pressed) => pressed && handleBlockTypeChange('code')}
          aria-label={t('composer_format_code_block')}
          onMouseDown={preserveEditorSelection}
          size="sm"
          variant="toolbar"
        >
          <SquareCode data-icon="inline-start" aria-hidden />
        </Toggle>
      </ActionTooltip>

      <ActionTooltip label={t('composer_format_bulleted_list')}>
        <Toggle
          pressed={listType === 'bullet'}
          onPressedChange={(pressed) => handleListTypeChange(pressed ? 'bullet' : null)}
          aria-label={t('composer_format_bulleted_list')}
          onMouseDown={preserveEditorSelection}
          size="sm"
          variant="toolbar"
        >
          <ListIcon data-icon="inline-start" aria-hidden />
        </Toggle>
      </ActionTooltip>
      <ActionTooltip label={t('composer_format_numbered_list')}>
        <Toggle
          pressed={listType === 'number'}
          onPressedChange={(pressed) => handleListTypeChange(pressed ? 'number' : null)}
          aria-label={t('composer_format_numbered_list')}
          onMouseDown={preserveEditorSelection}
          size="sm"
          variant="toolbar"
        >
          <ListOrdered data-icon="inline-start" aria-hidden />
        </Toggle>
      </ActionTooltip>
    </div>,
    container,
  );
}
