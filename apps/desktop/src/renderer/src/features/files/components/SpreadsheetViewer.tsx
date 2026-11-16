import { httpResponse } from '../../../../../shared/http';
import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { useVirtualizer } from '@tanstack/react-virtual';
import { CircleAlertIcon, LoaderCircleIcon, Table2Icon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { getElectronAPI } from '@/lib/rpc';
import { notify } from '@/features/notifications/notification-toast';
import {
  FileSaveCoordinator,
  type FileSaveController,
} from '../lib/file-save-coordinator';
import { DraftAwareFileSaveController } from '../lib/draft-aware-file-save-controller';
import {
  SPREADSHEET_MAX_FILE_BYTES,
  spreadsheetColumnLabel,
  type SpreadsheetSheet,
} from '../lib/spreadsheet-model';
import { settle } from '@/lib/settle';

const ROW_HEIGHT = 28;
const COLUMN_WIDTH = 144;
const ROW_HEADER_WIDTH = 52;
const COLUMN_HEADER_HEIGHT = 28;

type WorkerResponse =
  | {
      type: 'loaded';
      requestId: number;
      sheetNames: string[];
      sheet: SpreadsheetSheet | null;
    }
  | { type: 'sheet'; requestId: number; sheet: SpreadsheetSheet }
  | { type: 'serialized'; requestId: number; version: number; bytes: ArrayBuffer }
  | { type: 'error'; requestId: number; message: string };

type CellEditor = {
  row: number;
  column: number;
  initialValue: string;
};

type SpreadsheetGridProps = {
  sheet: SpreadsheetSheet;
  editable: boolean;
  onDraft: (row: number, column: number, input: string) => void;
  onCommit: (row: number, column: number, input: string) => void;
  onCancelDraft: () => void;
};

const SpreadsheetGrid = memo(function SpreadsheetGrid({
  sheet,
  editable,
  onDraft,
  onCommit,
  onCancelDraft,
}: SpreadsheetGridProps) {
  const { t } = useTranslation('chat');
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [editor, setEditor] = useState<CellEditor | null>(null);
  const rowVirtualizer = useVirtualizer({
    count: sheet.rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
    paddingStart: COLUMN_HEADER_HEIGHT,
  });
  const columnVirtualizer = useVirtualizer({
    horizontal: true,
    count: sheet.displayedColumns,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => COLUMN_WIDTH,
    overscan: 3,
    paddingStart: ROW_HEADER_WIDTH,
  });

  useEffect(() => {
    onCancelDraft();
    setEditor(null);
    rowVirtualizer.scrollToOffset(0);
    columnVirtualizer.scrollToOffset(0);
  }, [columnVirtualizer, onCancelDraft, rowVirtualizer, sheet.name]);

  if (sheet.displayedRows === 0 || sheet.displayedColumns === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 text-muted-foreground">
        <Table2Icon className="h-6 w-6" aria-hidden />
        <p className="text-sm">{t('spreadsheet_empty_sheet')}</p>
      </div>
    );
  }

  const beginEditing = (row: number, column: number, initialValue: string): void => {
    if (!editable) return;
    setEditor({ row, column, initialValue });
  };
  const commitEditing = (input: string): void => {
    if (!editor) return;
    if (input !== editor.initialValue) onCommit(editor.row, editor.column, input);
    onCancelDraft();
    setEditor(null);
  };
  const virtualColumns = columnVirtualizer.getVirtualItems();
  const totalWidth = columnVirtualizer.getTotalSize();
  const totalHeight = rowVirtualizer.getTotalSize();

  return (
    <div
      ref={scrollRef}
      className="min-h-0 flex-1 overflow-auto bg-background font-sans text-xs"
      role="grid"
      aria-rowcount={sheet.totalRows + 1}
      aria-colcount={sheet.totalColumns}
      aria-readonly={!editable}
      tabIndex={0}
      data-spreadsheet-grid
    >
      <div className="relative" style={{ width: totalWidth, height: totalHeight }}>
        <div
          className="sticky top-0 z-20 border-b border-border bg-muted"
          style={{ width: totalWidth, height: COLUMN_HEADER_HEIGHT }}
          role="row"
        >
          <div
            className="sticky left-0 z-30 flex items-center justify-center border-r border-border bg-muted text-muted-foreground"
            style={{ width: ROW_HEADER_WIDTH, height: COLUMN_HEADER_HEIGHT }}
            role="columnheader"
          />
          {virtualColumns.map((column) => (
            <div
              key={column.key}
              className="absolute top-0 flex items-center justify-center border-r border-border bg-muted px-2 font-medium text-muted-foreground"
              style={{ left: column.start, width: column.size, height: COLUMN_HEADER_HEIGHT }}
              role="columnheader"
              aria-colindex={sheet.startColumn + column.index + 1}
            >
              {spreadsheetColumnLabel(sheet.startColumn + column.index)}
            </div>
          ))}
        </div>

        {rowVirtualizer.getVirtualItems().map((virtualRow) => {
          const row = sheet.rows[virtualRow.index] ?? [];
          const actualRow = sheet.startRow + virtualRow.index;
          return (
            <div
              key={virtualRow.key}
              className="absolute left-0 border-b border-border/70"
              style={{
                top: 0,
                width: totalWidth,
                height: virtualRow.size,
                transform: `translateY(${virtualRow.start}px)`,
              }}
              role="row"
              aria-rowindex={actualRow + 2}
            >
              <div
                className="sticky left-0 z-10 flex items-center justify-end border-r border-border bg-muted px-2 tabular-nums text-muted-foreground"
                style={{ width: ROW_HEADER_WIDTH, height: virtualRow.size }}
                role="rowheader"
              >
                {actualRow + 1}
              </div>
              {virtualColumns.map((column) => {
                const value = row[column.index] ?? '';
                const actualColumn = sheet.startColumn + column.index;
                const isEditing = editor?.row === actualRow && editor.column === actualColumn;
                return (
                  <div
                    key={column.key}
                    className={cn(
                      'absolute top-0 flex items-center overflow-hidden border-r border-border/70 px-2 text-foreground selection:bg-primary/25',
                      editable && 'cursor-text focus:outline-hidden focus:ring-1 focus:ring-inset focus:ring-primary',
                      isEditing && 'z-10 p-0 ring-1 ring-inset ring-primary',
                    )}
                    style={{ left: column.start, width: column.size, height: virtualRow.size }}
                    role="gridcell"
                    aria-colindex={actualColumn + 1}
                    tabIndex={editable ? 0 : undefined}
                    title={value}
                    onDoubleClick={() => beginEditing(actualRow, actualColumn, value)}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget) return;
                      if (event.key !== 'Enter' && event.key !== 'F2') return;
                      event.preventDefault();
                      beginEditing(actualRow, actualColumn, value);
                    }}
                  >
                    {isEditing ? (
                      <input
                        autoFocus
                        data-spreadsheet-cell-editor
                        defaultValue={editor.initialValue}
                        className="h-full w-full bg-background px-2 text-xs text-foreground outline-hidden"
                        aria-label={`${spreadsheetColumnLabel(actualColumn)}${actualRow + 1}`}
                        onFocus={(event) => event.currentTarget.select()}
                        onChange={(event) => onDraft(
                          editor.row,
                          editor.column,
                          event.currentTarget.value,
                        )}
                        onBlur={(event) => commitEditing(event.currentTarget.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            event.currentTarget.blur();
                          } else if (event.key === 'Escape') {
                            event.preventDefault();
                            onCancelDraft();
                            setEditor(null);
                          }
                        }}
                      />
                    ) : (
                      <span className="w-full truncate select-text">{value}</span>
                    )}
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
});

async function revisionForBytes(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `sha256:${hex}`;
}

export const SpreadsheetViewer = memo(function SpreadsheetViewer({
  fileUrl,
  path,
  sizeBytes,
  workspaceId,
  editable = false,
  onSaveControllerChange,
}: {
  fileUrl: string;
  path: string;
  sizeBytes?: number;
  workspaceId: string;
  editable?: boolean;
  onSaveControllerChange?: (controller: FileSaveController | null) => void;
}) {
  const { t } = useTranslation('chat');
  const workerRef = useRef<Worker | null>(null);
  const coordinatorRef = useRef<FileSaveCoordinator<number> | null>(null);
  const saveControllerRef = useRef<DraftAwareFileSaveController | null>(null);
  const requestIdRef = useRef(0);
  const latestViewRequestRef = useRef(0);
  const editVersionRef = useRef(0);
  const serializeResolversRef = useRef(new Map<number, {
    resolve: (bytes: ArrayBuffer) => void;
    reject: (error: Error) => void;
  }>());
  const serializedBytesRef = useRef(new Map<number, ArrayBuffer>());
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [sheetNames, setSheetNames] = useState<string[]>([]);
  const [activeSheet, setActiveSheet] = useState<string | null>(null);
  const [sheet, setSheet] = useState<SpreadsheetSheet | null>(null);

  const serializeWorkbook = useCallback((version: number): Promise<ArrayBuffer> => {
    const worker = workerRef.current;
    if (!worker) return Promise.reject(new Error('The spreadsheet editor is not available.'));
    const requestId = ++requestIdRef.current;
    return new Promise((resolve, reject) => {
      serializeResolversRef.current.set(requestId, { resolve, reject });
      worker.postMessage({ type: 'serialize', requestId, version });
    });
  }, []);

  useEffect(() => {
    setSheetNames([]);
    setActiveSheet(null);
    setSheet(null);
    setError(null);
    editVersionRef.current = 0;
    serializedBytesRef.current.clear();
    if (sizeBytes != null && sizeBytes > SPREADSHEET_MAX_FILE_BYTES) {
      setStatus('error');
      setError(t('spreadsheet_file_too_large', {
        size: Math.round(SPREADSHEET_MAX_FILE_BYTES / (1024 * 1024)),
      }));
      return undefined;
    }

    setStatus('loading');
    const worker = new Worker(new URL('./SpreadsheetViewer.worker.ts', import.meta.url), {
      type: 'module',
    });
    workerRef.current = worker;
    const loadRequestId = ++requestIdRef.current;
    latestViewRequestRef.current = loadRequestId;
    let cancelled = false;
    const abortController = new AbortController();
    let coordinator: FileSaveCoordinator<number> | null = null;
    let saveController: DraftAwareFileSaveController | null = null;

    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const response = event.data;
      if (cancelled) return;
      if (response.type === 'serialized') {
        const resolver = serializeResolversRef.current.get(response.requestId);
        if (!resolver) return;
        serializeResolversRef.current.delete(response.requestId);
        resolver.resolve(response.bytes);
        return;
      }
      if (response.type === 'error') {
        const resolver = serializeResolversRef.current.get(response.requestId);
        if (resolver) {
          serializeResolversRef.current.delete(response.requestId);
          resolver.reject(new Error(response.message));
          return;
        }
        if (response.requestId !== latestViewRequestRef.current) return;
        setError(response.message);
        setStatus('error');
        return;
      }
      if (response.requestId !== latestViewRequestRef.current) return;
      if (response.type === 'loaded') {
        setSheetNames(response.sheetNames);
        setActiveSheet(response.sheet?.name ?? response.sheetNames[0] ?? null);
        setSheet(response.sheet);
      } else {
        setActiveSheet(response.sheet.name);
        setSheet(response.sheet);
      }
      setStatus('ready');
    };
    worker.onerror = (event) => {
      if (cancelled) return;
      const workerError = new Error(event.message || t('spreadsheet_parse_failed'));
      for (const resolver of serializeResolversRef.current.values()) resolver.reject(workerError);
      serializeResolversRef.current.clear();
      setError(workerError.message);
      setStatus('error');
    };

    void (async () => {
      const loaded = await settle(async () => {
        const response = await httpResponse(fileUrl, {
          cache: 'no-store',
          signal: abortController.signal,
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const contentLength = response.headers.get('content-length');
        if (
          contentLength !== null
          && Number.isFinite(Number(contentLength))
          && Number(contentLength) > SPREADSHEET_MAX_FILE_BYTES
        ) {
          throw new Error(t('spreadsheet_file_too_large', {
            size: Math.round(SPREADSHEET_MAX_FILE_BYTES / (1024 * 1024)),
          }));
        }
        const bytes = await response.arrayBuffer();
        if (bytes.byteLength > SPREADSHEET_MAX_FILE_BYTES) {
          throw new Error(t('spreadsheet_file_too_large', {
            size: Math.round(SPREADSHEET_MAX_FILE_BYTES / (1024 * 1024)),
          }));
        }
        const revision = await revisionForBytes(bytes);
        if (cancelled) return;
        if (editable) {
          coordinator = new FileSaveCoordinator<number>({
            initialRevision: revision,
            persist: async (version, expectedRevision) => {
              const serialized = await serializeWorkbook(version);
              serializedBytesRef.current.set(version, serialized);
              return getElectronAPI().fsWriteFile({
                scope: { kind: 'workspace', workspaceId },
                path,
                bytes: new Uint8Array(serialized),
                expectedRevision,
              });
            },
            onSaved: (_result, version) => {
              const serialized = serializedBytesRef.current.get(version);
              if (serialized && workerRef.current) {
                const committed = serialized.slice(0);
                workerRef.current.postMessage({ type: 'commit', version, bytes: committed }, [committed]);
              }
              for (const savedVersion of serializedBytesRef.current.keys()) {
                if (savedVersion <= version) serializedBytesRef.current.delete(savedVersion);
              }
            },
            onUnsavedDispose: () => {
              notify.danger(t('file_unsaved_after_close', { path }));
            },
          });
          coordinatorRef.current = coordinator;
          saveController = new DraftAwareFileSaveController(coordinator);
          saveControllerRef.current = saveController;
          onSaveControllerChange?.(saveController);
        }
        worker.postMessage({ type: 'load', requestId: loadRequestId, bytes, path }, [bytes]);
      });
      if (loaded.ok) return;
      const fetchError = loaded.error;
      if (cancelled || (fetchError instanceof DOMException && fetchError.name === 'AbortError')) return;
      setError(fetchError instanceof Error ? fetchError.message : String(fetchError));
      setStatus('error');
    })();

    return () => {
      cancelled = true;
      abortController.abort();
      for (const resolver of serializeResolversRef.current.values()) {
        resolver.reject(new Error('The spreadsheet editor closed before saving completed.'));
      }
      serializeResolversRef.current.clear();
      saveController?.dispose();
      if (saveControllerRef.current === saveController) saveControllerRef.current = null;
      if (coordinatorRef.current === coordinator) coordinatorRef.current = null;
      onSaveControllerChange?.(null);
      worker.terminate();
      if (workerRef.current === worker) workerRef.current = null;
    };
  }, [editable, fileUrl, onSaveControllerChange, path, serializeWorkbook, sizeBytes, t, workspaceId]);

  const selectSheet = (sheetName: string): void => {
    if (!workerRef.current || sheetName === activeSheet) return;
    const requestId = ++requestIdRef.current;
    latestViewRequestRef.current = requestId;
    setActiveSheet(sheetName);
    setStatus('loading');
    workerRef.current.postMessage({ type: 'select', requestId, sheetName });
  };

  const commitCellEdit = useCallback((row: number, column: number, input: string): void => {
    const worker = workerRef.current;
    const coordinator = coordinatorRef.current;
    const sheetName = activeSheet;
    if (!worker || !coordinator || !sheetName) return;
    const version = ++editVersionRef.current;
    setSheet((current) => {
      if (!current || current.name !== sheetName) return current;
      const rowOffset = row - current.startRow;
      const columnOffset = column - current.startColumn;
      if (rowOffset < 0 || columnOffset < 0 || rowOffset >= current.rows.length) return current;
      const rows = [...current.rows];
      const nextRow = [...(rows[rowOffset] ?? [])];
      nextRow[columnOffset] = input;
      rows[rowOffset] = nextRow;
      return { ...current, rows };
    });
    worker.postMessage({ type: 'edit', sheetName, row, column, input, version });
    coordinator.change(version);
  }, [activeSheet]);

  const stageCellDraft = useCallback((row: number, column: number, input: string): void => {
    saveControllerRef.current?.stageDraft(() => commitCellEdit(row, column, input));
  }, [commitCellEdit]);

  const cancelCellDraft = useCallback((): void => {
    saveControllerRef.current?.cancelDraft();
  }, []);

  if (status === 'error') {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center bg-background p-6 text-center">
        <div className="flex max-w-md flex-col items-center gap-2">
          <CircleAlertIcon className="h-6 w-6 text-destructive" aria-hidden />
          <p className="text-sm font-medium">{t('spreadsheet_parse_failed')}</p>
          <p className="text-xs text-muted-foreground">{error}</p>
        </div>
      </div>
    );
  }

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col bg-background"
      data-spreadsheet-viewer
      data-spreadsheet-editable={editable || undefined}
      onKeyDownCapture={(event) => {
        if (!editable || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 's') return;
        event.preventDefault();
        const target = event.target;
        if (target instanceof HTMLInputElement && target.hasAttribute('data-spreadsheet-cell-editor')) {
          target.blur();
          queueMicrotask(() => void saveControllerRef.current?.flush());
        } else {
          void saveControllerRef.current?.flush();
        }
      }}
    >
      {sheet?.truncated && (
        <div className="shrink-0 border-b border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
          {t('spreadsheet_preview_truncated', {
            rows: sheet.displayedRows,
            columns: sheet.displayedColumns,
          })}
        </div>
      )}
      {sheet ? (
        <SpreadsheetGrid
          sheet={sheet}
          editable={editable}
          onDraft={stageCellDraft}
          onCommit={commitCellEdit}
          onCancelDraft={cancelCellDraft}
        />
      ) : (
        status === 'ready' && (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 text-muted-foreground">
            <Table2Icon className="h-6 w-6" aria-hidden />
            <p className="text-sm">{t('spreadsheet_empty_workbook')}</p>
          </div>
        )
      )}
      {status === 'loading' && (
        <div className="absolute inset-0 z-40 flex items-center justify-center bg-background/75 backdrop-blur-[1px]">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <LoaderCircleIcon className="h-4 w-4 animate-spin" aria-hidden />
            {t('spreadsheet_loading')}
          </div>
        </div>
      )}
      {sheetNames.length > 0 && (
        <div className="flex h-9 shrink-0 items-center border-t border-border bg-muted/30">
          <div className="flex min-w-0 flex-1 self-stretch overflow-x-auto px-1">
            {sheetNames.map((sheetName) => (
              <button
                key={sheetName}
                type="button"
                className={cn(
                  'h-full shrink-0 border-r border-border px-3 text-xs text-muted-foreground hover:bg-hover hover:text-foreground',
                  activeSheet === sheetName && 'bg-background font-medium text-foreground',
                )}
                onClick={() => selectSheet(sheetName)}
                aria-pressed={activeSheet === sheetName}
              >
                {sheetName}
              </button>
            ))}
          </div>
          {sheet && (
            <div className="shrink-0 border-l border-border px-3 text-xs tabular-nums text-muted-foreground">
              {t('spreadsheet_dimensions', {
                rows: sheet.totalRows,
                columns: sheet.totalColumns,
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
});
