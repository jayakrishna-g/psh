import { useTranslation } from 'react-i18next';
import { FilesIcon, SearchIcon } from 'lucide-react';
import { Button } from '@/ui/button';
import { WorkspaceFilesPanel } from './WorkspaceFilesPanel';
import { FileTreeSearch } from './FileTreeSearch';
import { useFileSearch } from './FileSearchContext';

/** Icon-switched views stay mounted so search and tree expansion survive switching. */
export function FileSidebar({
  workspaceId,
  active = true,
  onOpenFile,
}: {
  workspaceId: string;
  active?: boolean;
  onOpenFile: (
    path: string,
    location?: { line: number; column?: number },
  ) => void;
}) {
  const { t } = useTranslation('chat');
  const { open, setOpen } = useFileSearch();
  return (
    <aside className="h-full min-h-0 bg-background" data-file-tree-sidebar>
      <div
        className="file-sidebar-island flex h-full min-h-0 flex-col overflow-hidden"
        onDragOver={(event) => event.stopPropagation()}
        onDrop={(event) => event.stopPropagation()}
      >
        <div className="secondary-sidebar-heading">
          <h3 className="min-w-0 flex-1 truncate">
            {t(open ? 'content_search_title' : 'file_explorer_title')}
          </h3>
          {/* Search lives with the files it searches; this switches between them. */}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="text-muted-foreground"
            title={t(open ? 'file_explorer_title' : 'content_search_title')}
            aria-label={t(open ? 'file_explorer_title' : 'content_search_title')}
            onClick={() => setOpen(!open)}
            data-file-sidebar-switch
          >
            {open ? <FilesIcon size="1em" aria-hidden /> : <SearchIcon size="1em" aria-hidden />}
          </Button>
        </div>
        <div className="min-h-0 flex-1" hidden={open}>
          <WorkspaceFilesPanel
            workspaceId={workspaceId}
            active={active && !open}
            onOpenFile={onOpenFile}
          />
        </div>
        <div className="min-h-0 flex-1" hidden={!open}>
          <FileTreeSearch
            workspaceId={workspaceId}
            enabled
            active={open}
            onOpenFile={onOpenFile}
          />
        </div>
      </div>
    </aside>
  );
}
