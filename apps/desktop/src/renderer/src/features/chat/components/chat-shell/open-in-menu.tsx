import React, { useCallback, useEffect, useState, type ReactElement } from 'react';
import { useTranslation } from 'react-i18next';
import CursorBrand from '@thesvg/react/cursor';
import FilesBrand from '@thesvg/react/files';
import SublimeTextBrand from '@thesvg/react/sublime-text';
import VisualStudioCodeBrand from '@thesvg/react/visual-studio-code';
import ZedBrand from '@thesvg/react/zed';
import { CheckIcon, ChevronDownIcon, CopyIcon } from 'lucide-react';
import { Button } from '@/ui/button';
import { DETAIL_ROW_ICON_CLASS } from '@/ui/detail-row';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { getElectronAPI } from '@/lib/rpc';
import type { EditorId, LaunchTarget } from '@/lib/rpc';

type EntryId = EditorId | 'finder';
type IconProps = React.SVGProps<SVGSVGElement>;
type IconComponent = (props: IconProps) => React.ReactElement;

// Each app in its own colors where it has them (VS Code's blue, Sublime's
// orange); Cursor, Zed and Files are monochrome marks in the text color.
const FilesIcon = (props: IconProps) => <FilesBrand {...props} variant="mono" fill="currentColor" />;
const CursorIcon = (props: IconProps) => <CursorBrand {...props} variant="mono" fill="currentColor" />;
const ZedIcon = (props: IconProps) => <ZedBrand {...props} variant="light" fill="currentColor" />;
const VSCodeIcon = (props: IconProps) => <VisualStudioCodeBrand {...props} />;
const SublimeTextIcon = (props: IconProps) => <SublimeTextBrand {...props} />;

type EditorEntry = {
  id: EntryId;
  label: string;
  icon: IconComponent;
  /** Whether this editor can open SSH workspaces. */
  supportsSsh: boolean;
};

const FOLDER_ENTRY: EditorEntry = { id: 'finder', label: 'Files', icon: FilesIcon, supportsSsh: false };

const EDITOR_ENTRIES: EditorEntry[] = [
  { id: 'vscode', label: 'VS Code', icon: VSCodeIcon, supportsSsh: true },
  { id: 'cursor', label: 'Cursor', icon: CursorIcon, supportsSsh: true },
  { id: 'zed', label: 'Zed', icon: ZedIcon, supportsSsh: true },
  { id: 'sublime', label: 'Sublime Text', icon: SublimeTextIcon, supportsSsh: false },
];

const ENTRIES: EditorEntry[] = [FOLDER_ENTRY, ...EDITOR_ENTRIES];
const VALID_ENTRY_IDS = new Set<string>(ENTRIES.map((entry) => entry.id));

const DEFAULT_STORAGE_KEY = 'cairnly-desktop-open-in-default';
const DEFAULT_FALLBACK: EntryId = 'vscode';

function loadDefault(): EntryId {
  try {
    const raw = localStorage.getItem(DEFAULT_STORAGE_KEY);
    if (raw && VALID_ENTRY_IDS.has(raw)) return raw as EntryId;
  } catch { /* ignore */ }
  return DEFAULT_FALLBACK;
}

function saveDefault(id: EntryId): void {
  try { localStorage.setItem(DEFAULT_STORAGE_KEY, id); } catch { /* ignore */ }
}

type OpenInMenuProps = {
  /** Local absolute path. Required for local workspaces. */
  path: string | null;
  /**
   * SSH connection details for remote workspaces. When provided, editor
   * launches use the editor's `--remote ssh-remote+...` syntax instead of
   * a plain local path. The generic Files opener + Sublime are hidden in this case.
   */
  ssh?: {
    host: string;
    user?: string;
    port?: number;
    configAlias?: string;
    remotePath: string;
  } | null;
  /** A split button (default), or a row of the chat's details card. */
  variant?: 'split' | 'row';
};

/**
 * Split-button menu for opening the chat's workspace in an external editor.
 * Detects which editors are installed (via `detectEditors` IPC) and hides
 * unavailable ones. Selecting an item launches via the `launchEditor` IPC
 * (CLI-based, not URI scheme) AND becomes the new default.
 */
export function OpenInMenu({ path, ssh, variant = 'split' }: OpenInMenuProps) {
  const { t } = useTranslation('chat');
  const [defaultId, setDefaultId] = useState<EntryId>(loadDefault);
  const [availability, setAvailability] = useState<Record<EditorId, boolean> | null>(null);

  useEffect(() => {
    let cancelled = false;
    void getElectronAPI()
      .detectEditors()
      .then((avail) => { if (!cancelled) setAvailability(avail); })
      .catch(() => { if (!cancelled) setAvailability(null); });
    return () => { cancelled = true; };
  }, []);

  // Filter entries by SSH applicability + (for editors) availability.
  const visibleEntries = ENTRIES.filter((e) => {
    if (ssh && !e.supportsSsh) return false;
    if (e.id === 'finder') return !ssh;
    if (!availability) return true; // before detection completes, show everything
    return availability[e.id];
  });

  // If the saved default got hidden (SSH workspace, editor uninstalled),
  // fall back to the first visible entry for the trigger button.
  const defaultEntry =
    visibleEntries.find((e) => e.id === defaultId) ?? visibleEntries[0];

  const handleOpen = useCallback(
    async (entry: EditorEntry) => {
      if (entry.id === 'finder') {
        if (!path) return;
        await getElectronAPI().revealPath(path);
      } else {
        let target: LaunchTarget;
        if (ssh) {
          target = {
            kind: 'ssh',
            host: ssh.host,
            user: ssh.user,
            port: ssh.port,
            configAlias: ssh.configAlias,
            remotePath: ssh.remotePath,
          };
        } else {
          if (!path) return;
          target = { kind: 'local', path };
        }
        await getElectronAPI().launchEditor(entry.id as EditorId, target);
      }
      if (entry.id !== defaultId) {
        setDefaultId(entry.id);
        saveDefault(entry.id);
      }
    },
    [defaultId, path, ssh],
  );

  const handleCopyPath = useCallback(() => {
    const text = ssh
      ? `${ssh.configAlias || `${ssh.user ? `${ssh.user}@` : ''}${ssh.host}${ssh.port ? `:${ssh.port}` : ''}`}:${ssh.remotePath}`
      : path;
    if (!text) return;
    void navigator.clipboard?.writeText(text).catch(() => {});
  }, [path, ssh]);

  if (!path && !ssh) return null;
  if (!defaultEntry) return null;
  const DefaultIcon = defaultEntry.icon;

  // One menu for both shapes: every editor (the default checked), then the path.
  const menu = (trigger: ReactElement) => (
    <DropdownMenu>
      <DropdownMenuTrigger render={trigger} />
      <DropdownMenuContent align="end" className="min-w-44">
        <DropdownMenuLabel className="text-xs uppercase tracking-wide text-muted-foreground/70">
          {t('open_in')}
        </DropdownMenuLabel>
        {visibleEntries.map((entry) => {
          const Icon = entry.icon;
          const isDefault = entry.id === defaultEntry.id;
          return (
            <DropdownMenuItem
              key={entry.id}
              onClick={() => void handleOpen(entry)}
              className="gap-2"
            >
              <Icon className="h-3.5 w-3.5" />
              <span className="flex-1">{entry.label}</span>
              <CheckIcon
                className={cn(
                  'h-3.5 w-3.5 text-muted-foreground',
                  !isDefault && 'invisible',
                )}
              />
            </DropdownMenuItem>
          );
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={handleCopyPath} className="gap-2">
          <CopyIcon className="h-3.5 w-3.5" />
          <span>{t('copy_path')}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  // A row of the chat's details card: "Open in VS Code" in the app's colors,
  // the other editors behind the chevron past its divider.
  if (variant === 'row') {
    return (
      <div className="cairnly-detail-split flex h-8 min-w-0 items-center rounded-lg transition-colors" data-open-in-row>
        <button
          type="button"
          className="cairnly-detail-row flex h-full min-w-0 flex-1 items-center gap-2.5 rounded-s-lg px-2.5 text-left outline-hidden"
          onClick={() => void handleOpen(defaultEntry)}
        >
          <DefaultIcon aria-hidden className={cn(DETAIL_ROW_ICON_CLASS, 'text-muted-foreground')} />
          <span className="truncate">{t('open_in_label', { app: defaultEntry.label })}</span>
        </button>
        <span aria-hidden className="h-4 w-px shrink-0 bg-border/65" />
        {menu(
          <Button
            variant="ghost"
            size="icon"
            className="cairnly-detail-row h-8 w-8 shrink-0 rounded-e-lg rounded-s-none text-muted-foreground hover:text-muted-foreground [&_svg]:size-4"
            title={t('open_in_ellipsis')}
            aria-label={t('open_in_ellipsis')}
          >
            <ChevronDownIcon size="1em" />
          </Button>,
        )}
      </div>
    );
  }

  // The app's icon says it all; its name is the tooltip and the label.
  return (
    <div className="flex items-center">
      <div className="flex items-center text-muted-foreground">
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 rounded-r-none [&_svg]:size-3.5"
          onClick={() => void handleOpen(defaultEntry)}
          title={t('open_in_label', { app: defaultEntry.label })}
          aria-label={t('open_in_label', { app: defaultEntry.label })}
        >
          <DefaultIcon className="h-4 w-4" />
        </Button>
        {menu(
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-5 rounded-l-none px-0 [&_svg]:size-3.5"
            title={t('open_in_ellipsis')}
            aria-label={t('open_in_ellipsis')}
          >
            <ChevronDownIcon className="h-3 w-3" />
          </Button>,
        )}
      </div>
    </div>
  );
}
