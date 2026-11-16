import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { FolderIcon } from 'lucide-react';
import { Popover, PopoverAnchor, PopoverContent } from '@/ui/popover';
import { cn } from '@/lib/utils';
import type { FileSystemScope } from '@/lib/rpc';
import { folderListingQuery } from '../lib/folder-listing-query';
import {
  completeTypedPath,
  completionSource,
  matchingFolders,
  resolveTypedFolder,
} from '../lib/folder-path-input';

type FolderPathFieldProps = {
  scope: FileSystemScope;
  /** The folder on screen, shown until someone types. */
  currentPath: string;
  includeHidden: boolean;
  onNavigate: (path: string) => void;
};

/**
 * The folder on screen as a path to type or paste: Enter goes there. Folders
 * matching the name being typed are listed under it; Tab completes the first,
 * or the one picked with the arrow keys.
 */
export function FolderPathField({
  scope,
  currentPath,
  includeHidden,
  onNavigate,
}: FolderPathFieldProps) {
  const { t } = useTranslation('workspace');
  const listId = useId();
  const anchorRef = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);

  const source = draft === null ? null : completionSource(draft, currentPath);
  const folder = source?.folder ?? null;
  const partial = source?.partial ?? '';
  const showHidden = includeHidden || partial.startsWith('.');
  const listing = useQuery({
    ...folderListingQuery(scope, folder ?? '', showHidden),
    enabled: open && folder !== null,
    retry: false,
  });
  const matches = useMemo(
    () => (folder !== null && listing.data ? matchingFolders(listing.data.entries, partial) : []),
    [folder, listing.data, partial],
  );
  const listed = open && matches.length > 0;

  const reset = () => {
    setDraft(null);
    setOpen(false);
    setActive(-1);
  };
  const go = (path: string) => {
    reset();
    onNavigate(path);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (matches.length === 0) return;
      event.preventDefault();
      setOpen(true);
      setActive((index) => event.key === 'ArrowDown'
        ? (index + 1) % matches.length
        : index <= 0 ? matches.length - 1 : index - 1);
    } else if (event.key === 'Tab' && !event.shiftKey && listed) {
      event.preventDefault();
      setDraft(completeTypedPath(draft ?? '', matches[Math.max(active, 0)].name));
      setActive(-1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const picked = listed ? matches[active] : undefined;
      const target = picked?.path ?? (draft === null ? null : resolveTypedFolder(draft, currentPath));
      if (target) go(target);
    }
    // With the list open Escape closes it first, as the topmost layer; after
    // that Escape belongs to whatever holds the picker.
  };

  return (
    <Popover open={listed} onOpenChange={(next) => { if (!next) { setOpen(false); setActive(-1); } }}>
      <PopoverAnchor render={<div ref={anchorRef} className="min-w-0 flex-1" />}>
        <input
          role="combobox"
          aria-label={t('folder_path')}
          aria-expanded={listed}
          aria-controls={listed ? listId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={listed && active >= 0 ? `${listId}-${active}` : undefined}
          value={draft ?? currentPath}
          placeholder={t('folder_path_placeholder')}
          title={currentPath}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => {
            setDraft(event.target.value);
            setOpen(true);
            setActive(-1);
          }}
          onKeyDown={handleKeyDown}
          onBlur={reset}
          className="h-7 w-full min-w-0 rounded-md border border-transparent bg-muted/50 px-2 text-xs text-foreground outline-hidden transition-colors placeholder:text-muted-foreground hover:border-border focus:border-input focus:bg-background focus-visible:ring-1 focus-visible:ring-ring"
          data-folder-path-field
        />
      </PopoverAnchor>
      <PopoverContent
        id={listId}
        role="listbox"
        aria-label={t('folder_path_matches')}
        align="start"
        className="max-h-64 w-(--anchor-width) overflow-y-auto p-1.5"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        // Typing carries on in the field while the list is clicked or scrolled.
        onMouseDown={(event) => event.preventDefault()}
        onInteractOutside={(event) => {
          if (anchorRef.current?.contains(event.target as Node)) event.preventDefault();
        }}
      >
        {matches.map((entry, index) => (
          <div
            key={entry.path}
            id={`${listId}-${index}`}
            role="option"
            aria-selected={index === active}
            onMouseEnter={() => setActive(index)}
            onClick={() => go(entry.path)}
            className={cn(
              'flex cursor-default select-none items-center gap-2 rounded-md px-2 py-1.5 text-xs',
              index === active && 'state-selected',
            )}
          >
            <FolderIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 truncate">{entry.name}</span>
          </div>
        ))}
      </PopoverContent>
    </Popover>
  );
}
