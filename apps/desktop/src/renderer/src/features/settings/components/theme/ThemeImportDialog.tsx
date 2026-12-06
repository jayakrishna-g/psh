import { useEffect, useRef, useState, type ChangeEvent, type DragEvent, type UIEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { DownloadIcon, PlusIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import {
  getCustomThemes,
  installCustomTheme,
  parseThemeFile,
  removeCustomTheme,
  THEME_FILE_VERSION,
  updateCustomTheme,
  type ThemeDefinition,
} from '@/lib/theme/palette';
import {
  humanizeThemeName,
  isVsCodeThemeFile,
  pairVsCodeThemes,
  parseThemeJson,
  parseVsCodeThemeFile,
  resolveThemeLabelCollisions,
} from '@/lib/theme/vscode-theme-import';
import { Alert, AlertDescription } from '@/ui/alert';
import { Button } from '@/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/ui/dialog';
import { ThemeSearchSection } from './ThemeSearchSection';

/**
 * Checked on the size before the bytes are read: a large file would
 * otherwise be pulled into memory, highlighted and rendered, which locks the
 * UI for as long as that takes.
 */
const MAX_THEME_FILE_BYTES = 256 * 1024;

/** Highlighting rebuilds markup per keystroke; oversized pastes stay plain text. */
const MAX_HIGHLIGHTED_JSON_LENGTH = 20_000;

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} bytes`;
}

function escapeJsonHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character] ?? character,
  );
}

function highlightJson(value: string): string {
  const tokenPattern = /"(?:\\.|[^"\\])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g;
  let highlighted = '';
  let cursor = 0;
  for (const match of value.matchAll(tokenPattern)) {
    const token = match[0];
    const index = match.index ?? 0;
    highlighted += escapeJsonHtml(value.slice(cursor, index));
    let tokenClass = 'text-[var(--app-theme-secondary-foreground,var(--color-amber-600))]';
    if (token.startsWith('"')) {
      tokenClass = /^\s*:/.test(value.slice(index + token.length))
        ? 'text-[var(--app-theme-accent,var(--color-blue-600))]'
        : 'text-[var(--app-theme-message-action,var(--color-emerald-600))]';
    } else if (token === 'true' || token === 'false' || token === 'null') {
      tokenClass = 'text-[var(--app-theme-accent-surface-foreground,var(--color-violet-600))]';
    }
    highlighted += `<span class="${tokenClass}">${escapeJsonHtml(token)}</span>`;
    cursor = index + token.length;
  }
  return highlighted + escapeJsonHtml(value.slice(cursor));
}

/** A textarea over its own highlighted copy, as T3 Code's theme dialog has it. */
function ThemeJsonEditor({ id, value, onChange }: { id: string; value: string; onChange: (value: string) => void }) {
  const highlightRef = useRef<HTMLPreElement>(null);
  const isPlainText = value.length > MAX_HIGHLIGHTED_JSON_LENGTH;
  const highlightedJson = isPlainText ? '' : highlightJson(value);
  const syncScroll = (event: UIEvent<HTMLTextAreaElement>) => {
    const highlightElement = highlightRef.current;
    if (!highlightElement) return;
    highlightElement.scrollTop = event.currentTarget.scrollTop;
    highlightElement.scrollLeft = event.currentTarget.scrollLeft;
  };
  return (
    <div className="relative overflow-hidden rounded-xl border border-input bg-background shadow-xs/5 focus-within:border-ring focus-within:ring-3 focus-within:ring-inset focus-within:ring-ring/24">
      {isPlainText ? null : (
        <pre
          ref={highlightRef}
          aria-hidden
          className="pointer-events-none absolute inset-0 m-0 overflow-hidden whitespace-pre-wrap break-words p-3 font-mono text-xs leading-5 text-foreground"
        >
          <code dangerouslySetInnerHTML={{ __html: highlightedJson }} />
        </pre>
      )}
      <textarea
        className={cn(
          'relative z-10 block min-h-44 w-full resize-y overflow-auto bg-transparent p-3 font-mono text-xs leading-5 caret-foreground outline-none placeholder:text-muted-foreground selection:bg-primary selection:text-primary-foreground',
          isPlainText ? 'text-foreground' : 'text-transparent',
        )}
        id={id}
        onChange={(event) => onChange(event.currentTarget.value)}
        onScroll={syncScroll}
        placeholder={'{\n  "version": 1,\n  "name": "Aurora",\n  "appearance": "light",\n  "colors": { ... }\n}'}
        spellCheck={false}
        value={value}
      />
    </div>
  );
}

type ImportableThemeFile = { name: string; size: number; text: () => Promise<string> };

/** A Cairnly theme file or a VS Code colour theme, whichever this is. */
function parseAnyThemeFile(value: unknown): ThemeDefinition {
  return isVsCodeThemeFile(value) ? parseVsCodeThemeFile(value) : parseThemeFile(value);
}

type Attempt<T> = { ok: true; value: T } | { ok: false; message: string };

/**
 * Every try/catch the dialog needs, out here: the React Compiler cannot lower
 * a conditional or optional chain inside a try statement, and one in the
 * component would make it skip the whole dialog.
 */
function attempt<T>(run: () => T, fallback: string): Attempt<T> {
  try {
    return { ok: true, value: run() };
  } catch (cause) {
    return { ok: false, message: cause instanceof Error ? cause.message : fallback };
  }
}

async function attemptAsync<T>(run: () => Promise<T>, fallback: string): Promise<Attempt<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (cause) {
    return { ok: false, message: cause instanceof Error ? cause.message : fallback };
  }
}

/** The theme under a free name: the file's own when it is new, else "Name (n)". */
function versionedCopy(theme: ThemeDefinition, preferredName?: string | null): ThemeDefinition {
  const copyNamed = (name: string) =>
    parseThemeFile({
      version: THEME_FILE_VERSION,
      name,
      appearance: theme.appearance,
      colors: theme.colors,
      ...(theme.variants ? { variants: theme.variants } : {}),
      ...(theme.managed ? { managed: true } : {}),
    });
  if (preferredName && preferredName.toLowerCase() !== theme.label.toLowerCase()) {
    const candidate = copyNamed(preferredName.slice(0, 48));
    if (!getCustomThemes().some((existing) => existing.id === candidate.id)) return candidate;
  }
  for (let copy = 1; copy < 100; copy += 1) {
    const candidate = copyNamed(`${theme.label.slice(0, 48 - ` (${copy})`.length)} (${copy})`);
    if (getCustomThemes().some((existing) => existing.id === candidate.id)) continue;
    return candidate;
  }
  throw new Error(`Too many copies of "${theme.label}".`);
}

/** Install an already-installed theme again: over the old one, or beside it. */
function resolveConflict(theme: ThemeDefinition, mode: 'update' | 'copy', preferredName: string | null): ThemeDefinition {
  if (mode === 'copy') return installCustomTheme(versionedCopy(theme, preferredName));
  const existingTheme = getCustomThemes().find((candidate) => candidate.id === theme.id);
  return updateCustomTheme(existingTheme?.collection ? { ...theme, collection: existingTheme.collection } : theme);
}

/**
 * Settings → Appearance → Add theme: T3 Code's ThemeImportDialog. Open VSX
 * search on top; below it, theme files (ours or VS Code's) to drop, pick or
 * paste. Several files install at once, a light/dark pair becomes one theme,
 * and a theme that is already installed can be updated or kept alongside.
 *
 * Portions copyright (c) 2026 T3 Tools Inc., used under the MIT License
 * (https://github.com/pingdotgg/t3code/blob/main/LICENSE).
 */
export function ThemeImportDialog({
  open,
  onOpenChange,
  onImported,
  onImportedMany,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImported: (theme: ThemeDefinition) => boolean;
  onImportedMany: (themes: ReadonlyArray<ThemeDefinition>, context: { updated: boolean }) => void;
}) {
  const { t } = useTranslation('settings');
  const { t: tc } = useTranslation('common');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [json, setJson] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isReading, setIsReading] = useState(false);
  const [isDropTarget, setIsDropTarget] = useState(false);
  const [conflicts, setConflicts] = useState<ReadonlyArray<ThemeDefinition> | null>(null);
  const importRequestRef = useRef(0);

  const [renderedOpen, setRenderedOpen] = useState(open);
  if (renderedOpen !== open) {
    setRenderedOpen(open);
    setIsDropTarget(false);
    if (open) {
      setJson('');
      setFileName(null);
      setError(null);
      setIsReading(false);
      setConflicts(null);
    }
  }
  useEffect(() => {
    if (!open) return;
    importRequestRef.current += 1;
    return () => {
      importRequestRef.current += 1;
    };
  }, [open]);

  const oversizedMessage = (bytes: number): string | null =>
    bytes <= MAX_THEME_FILE_BYTES
      ? null
      : t('theme_file_too_large', { size: formatByteSize(bytes), limit: formatByteSize(MAX_THEME_FILE_BYTES) });

  const readThemeFile = async (file: ImportableThemeFile) => {
    const oversized = oversizedMessage(file.size);
    if (oversized) {
      setError(oversized);
      return;
    }
    const requestId = ++importRequestRef.current;
    setIsReading(true);
    const read = await attemptAsync(() => file.text(), '');
    if (requestId !== importRequestRef.current) return;
    setIsReading(false);
    if (!read.ok) {
      setError(t('theme_file_unreadable'));
      return;
    }
    setJson(read.value);
    setFileName(file.name);
    setError(null);
  };

  const installThemeBatch = async (files: ReadonlyArray<ImportableThemeFile>, requestId: number) => {
    const failures: string[] = [];
    const parsed: Array<{ theme: ThemeDefinition; sourceName: string }> = [];
    for (const file of files) {
      if (oversizedMessage(file.size)) {
        failures.push(t('theme_file_too_large_short', { name: file.name }));
        continue;
      }
      const result = await attemptAsync(
        async () => parseAnyThemeFile(parseThemeJson(await file.text())),
        t('theme_invalid'),
      );
      if (result.ok) parsed.push({ sourceName: file.name, theme: result.value });
      else failures.push(`${file.name}: ${result.message}`);
    }
    if (requestId !== importRequestRef.current) return;
    const installed: ThemeDefinition[] = [];
    const conflicting: ThemeDefinition[] = [];
    for (const theme of pairVsCodeThemes(resolveThemeLabelCollisions(parsed))) {
      if (getCustomThemes().some((existing) => existing.id === theme.id)) {
        conflicting.push(theme);
        continue;
      }
      const result = attempt(() => installCustomTheme(theme), t('theme_invalid'));
      if (result.ok) installed.push(result.value);
      else failures.push(`${theme.label}: ${result.message}`);
    }
    if (installed.length > 0) onImportedMany(installed, { updated: false });
    if (failures.length > 0) setError(failures.join('; '));
    else if (conflicting.length > 0) setConflicts(conflicting);
    else if (installed.length > 0) onOpenChange(false);
  };

  const readThemeBatch = (files: ReadonlyArray<ImportableThemeFile>) => {
    const requestId = ++importRequestRef.current;
    setIsReading(true);
    return installThemeBatch(files, requestId).finally(() => {
      if (requestId === importRequestRef.current) setIsReading(false);
    });
  };

  const readThemeFiles = (files: ReadonlyArray<ImportableThemeFile>) => {
    if (files.length === 0) return;
    if (files.length === 1) void readThemeFile(files[0]!);
    else void readThemeBatch(files);
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = [...(event.currentTarget.files ?? [])];
    event.currentTarget.value = '';
    readThemeFiles(files);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDropTarget(false);
    readThemeFiles([...event.dataTransfer.files]);
  };

  const resolveConflicts = (mode: 'update' | 'copy') => {
    if (!conflicts) return;
    const resolved: ThemeDefinition[] = [];
    const failures: string[] = [];
    const preferredName =
      conflicts.length === 1 && fileName ? humanizeThemeName(fileName.replace(/\.[^.]+$/, '')) : null;
    for (const theme of conflicts) {
      const result = attempt(() => resolveConflict(theme, mode, preferredName), t('theme_invalid'));
      if (result.ok) resolved.push(result.value);
      else failures.push(`${theme.label}: ${result.message}`);
    }
    if (resolved.length > 0) onImportedMany(resolved, { updated: mode === 'update' });
    setConflicts(null);
    if (failures.length > 0) setError(failures.join('; '));
    else onOpenChange(false);
  };

  const handleSubmit = () => {
    const oversized = oversizedMessage(json.length);
    if (oversized) {
      setError(oversized);
      return;
    }
    const parsed = attempt(() => parseAnyThemeFile(parseThemeJson(json)), t('theme_invalid'));
    if (!parsed.ok) {
      setError(parsed.message);
      return;
    }
    const theme = parsed.value;
    if (getCustomThemes().some((existing) => existing.id === theme.id)) {
      setError(null);
      setConflicts([theme]);
      return;
    }
    const installed = attempt(() => installCustomTheme(theme), t('theme_invalid'));
    if (!installed.ok) {
      setError(installed.message);
      return;
    }
    if (!onImported(installed.value)) {
      // If removing fails too the theme just stays installed; the message holds.
      attempt(() => removeCustomTheme(installed.value.id), '');
      setError(t('theme_added_not_selected'));
      return;
    }
    onOpenChange(false);
  };

  const dropHandlers = {
    onDragEnter: (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      setIsDropTarget(true);
    },
    onDragOver: (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      setIsDropTarget(true);
    },
    onDragLeave: (event: DragEvent<HTMLDivElement>) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
      setIsDropTarget(false);
    },
    onDrop: handleDrop,
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) setError(null);
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="flex max-h-[85vh] max-w-3xl flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="p-6 pb-3">
          <DialogTitle>{t('theme_add_title')}</DialogTitle>
        </DialogHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 pb-6 pt-1">
          <ThemeSearchSection
            open={open}
            onInstalled={(themes, context) => {
              onImportedMany(themes, context);
              onOpenChange(false);
            }}
          />

          <div className="flex items-center gap-3" aria-hidden>
            <div className="h-px flex-1 bg-border" />
            <span className="text-2xs uppercase tracking-wider text-muted-foreground">{t('theme_add_or_file')}</span>
            <div className="h-px flex-1 bg-border" />
          </div>

          {conflicts ? (
            <div className="space-y-3">
              <div className="rounded-xl border border-border/70 bg-muted/20 p-3">
                <p className="text-sm font-medium">{t('theme_already_installed')}</p>
                <p className="mt-1 text-xs text-muted-foreground">{conflicts.map((theme) => theme.label).join(', ')}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" onClick={() => resolveConflicts('update')}>
                  {t('theme_update_existing')}
                </Button>
                <Button size="sm" variant="outline" onClick={() => resolveConflicts('copy')}>
                  {t('theme_keep_both')}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setConflicts(null)}>
                  {tc('back')}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => onOpenChange(false)}>
                  {tc('cancel')}
                </Button>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <div
                className={cn(
                  'flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed px-3 py-3 transition-colors',
                  isDropTarget ? 'border-ring bg-accent/20' : 'border-border/80 bg-muted/20',
                )}
                {...dropHandlers}
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium">{t('theme_file_label')}</p>
                  <p className="truncate text-xs text-muted-foreground">{fileName ?? t('theme_file_hint')}</p>
                </div>
                <Button disabled={isReading} size="sm" variant="outline" onClick={() => fileInputRef.current?.click()}>
                  <DownloadIcon />
                  {isReading ? t('theme_reading') : t('theme_choose_files')}
                </Button>
                <input
                  ref={fileInputRef}
                  accept=".json,.jsonc,application/json"
                  className="sr-only"
                  onChange={handleFileChange}
                  multiple
                  type="file"
                />
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium" htmlFor="theme-json-editor">
                  {t('theme_json_label')}
                </label>
                <ThemeJsonEditor id="theme-json-editor" onChange={setJson} value={json} />
              </div>
              <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                <Button variant="ghost" onClick={() => onOpenChange(false)}>
                  {tc('cancel')}
                </Button>
                <Button disabled={!json.trim() || isReading} onClick={handleSubmit}>
                  <PlusIcon />
                  {t('theme_add')}
                </Button>
              </div>
            </div>
          )}

          {error ? (
            <Alert aria-live="polite" variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
