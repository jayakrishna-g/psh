import type { ComponentProps } from 'react';
import { MessageSquareText, ClipboardIcon, FileIcon, FolderIcon } from 'lucide-react';
import type { ScratchType } from 'cairnly-runtime-bindings/scratchpad';

import { AnnotationIcon } from '../annotations/annotation-icon';

export function ScratchTypeIcon({
  scratchType,
  ...props
}: ComponentProps<typeof FileIcon> & { scratchType: ScratchType }) {
  let Icon = FileIcon;
  if (scratchType === 'paste') Icon = ClipboardIcon;
  if (scratchType === 'folder') Icon = FolderIcon;
  if (scratchType === 'conversation') Icon = MessageSquareText;
  if (scratchType === 'annotation') Icon = AnnotationIcon;
  // The file, paste, folder and document glyphs came from react-icons, which
  // size to the text (1em); the conversation and annotation glyphs were always
  // Lucide's own, so they keep its size (and match AnnotationIcon exactly).
  const followsText = Icon !== MessageSquareText && Icon !== AnnotationIcon;
  return followsText ? <Icon size="1em" {...props} /> : <Icon {...props} />;
}
