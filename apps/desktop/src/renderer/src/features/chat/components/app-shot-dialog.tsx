import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  CircleAlert,
  LoaderCircle,
  Monitor,
  RefreshCw,
  ScanLine,
  Settings,
} from 'lucide-react';
import type {
  AppShotCapture,
  AppShotResult,
  AppShotSource,
} from '@shared/app-shot-types';

import { Alert, AlertDescription, AlertTitle } from '@/ui/alert';
import { Button } from '@/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/ui/dialog';
import { EmptyState } from '@/ui/empty-state';
import { ScrollArea } from '@/ui/scroll-area';
import { Separator } from '@/ui/separator';
import { Skeleton } from '@/ui/skeleton';
import { getElectronAPI } from '@/lib/rpc';
import { settle } from '@/lib/settle';

type AppShotDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled?: boolean;
  onAttach: (file: File) => boolean;
};

type AppShotError =
  | 'permission-required'
  | 'settings-failed'
  | 'capture-failed'
  | 'source-unavailable';

function fileFromCapture(capture: AppShotCapture): File {
  const bytes = Uint8Array.from(capture.bytes);
  return new File([bytes.buffer], capture.fileName, { type: 'image/png' });
}

export function AppShotDialog({
  open,
  onOpenChange,
  disabled = false,
  onAttach,
}: AppShotDialogProps) {
  const { t } = useTranslation('chat');
  const [sources, setSources] = useState<AppShotSource[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isOpeningSettings, setIsOpeningSettings] = useState(false);
  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(null);
  const [error, setError] = useState<AppShotError | null>(null);
  const requestGenerationRef = useRef(0);
  const callbacksRef = useRef({ onAttach, onOpenChange });
  useLayoutEffect(() => {
    callbacksRef.current = { onAttach, onOpenChange };
  });

  const close = useCallback(() => callbacksRef.current.onOpenChange(false), []);

  const acceptCapture = useCallback((capture: AppShotCapture): boolean => {
    if (!callbacksRef.current.onAttach(fileFromCapture(capture))) {
      setError('capture-failed');
      return false;
    }
    close();
    return true;
  }, [close]);

  const handleTerminalResult = useCallback((result: AppShotResult): boolean => {
    if (result.status === 'captured') return acceptCapture(result.capture);
    if (result.status === 'cancelled') {
      close();
      return true;
    }
    if (result.status === 'permission-required') {
      setError('permission-required');
      return true;
    }
    if (result.status === 'failed') {
      setError(result.code);
      return true;
    }
    return false;
  }, [acceptCapture, close]);

  const loadSources = useCallback(async () => {
    const generation = ++requestGenerationRef.current;
    setIsLoading(true);
    setSelectedSourceId(null);
    setError(null);
    setSources([]);
    const settled = await settle(async () => {
      const result = await getElectronAPI().appShotOpenPicker();
      if (generation !== requestGenerationRef.current || !open) return;
      if (handleTerminalResult(result)) return;
      if (result.status === 'sources') setSources(result.sources);
    });
    if (!settled.ok) {
      if (generation === requestGenerationRef.current && open) setError('capture-failed');
    }
    if (generation === requestGenerationRef.current) setIsLoading(false);
  }, [handleTerminalResult, open]);

  useEffect(() => {
    if (!open) {
      requestGenerationRef.current += 1;
      setSources([]);
      setSelectedSourceId(null);
      setError(null);
      setIsLoading(false);
      setIsOpeningSettings(false);
      return;
    }
    if (disabled) {
      close();
      return;
    }
    // StrictMode can replay setup before the first request starts. Only the
    // surviving dialog lifetime may load sources or open a Wayland portal.
    const generation = requestGenerationRef.current;
    queueMicrotask(() => {
      if (generation === requestGenerationRef.current) void loadSources();
    });
    return () => {
      requestGenerationRef.current += 1;
    };
  }, [close, disabled, loadSources, open]);

  const selectSource = useCallback(async (source: AppShotSource) => {
    if (disabled || selectedSourceId !== null) return;
    const generation = ++requestGenerationRef.current;
    setSelectedSourceId(source.id);
    setError(null);
    const attempted = await settle(async () => {
      const result = await getElectronAPI().appShotCaptureSource({ sourceId: source.id });
      if (generation !== requestGenerationRef.current || !open) return;
      handleTerminalResult(result);
    });
    if (!attempted.ok) {
      if (generation === requestGenerationRef.current && open) setError('capture-failed');
    }
    if (generation === requestGenerationRef.current) setSelectedSourceId(null);
  }, [disabled, handleTerminalResult, open, selectedSourceId]);

  const openScreenRecordingSettings = useCallback(async () => {
    if (isOpeningSettings || disabled) return;
    setIsOpeningSettings(true);
    const settled = await settle(async () => {
      const result = await getElectronAPI().appShotOpenScreenRecordingSettings();
      if (result.status !== 'opened') setError('settings-failed');
    });
    if (!settled.ok) {
      setError('settings-failed');
    }
    setIsOpeningSettings(false);
  }, [disabled, isOpeningSettings]);

  const isPermissionError = error === 'permission-required' || error === 'settings-failed';

  const errorMessage = error === 'permission-required'
    ? t('app_shot_permission_required')
    : error === 'settings-failed'
      ? t('app_shot_settings_failed')
    : error === 'source-unavailable'
      ? t('app_shot_source_unavailable')
      : t('app_shot_capture_failed');

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[min(78vh,44rem)] max-w-4xl flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="px-6 pb-4 pt-6 text-left">
          <DialogTitle className="flex items-center gap-2">
            <ScanLine className="size-5" aria-hidden />
            {t('app_shot_title')}
          </DialogTitle>
          <DialogDescription>{t('app_shot_description')}</DialogDescription>
        </DialogHeader>

        <Separator />

        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex items-center justify-between gap-3 px-6 py-3">
            <span className="text-xs text-muted-foreground">
              {isLoading
                ? t('app_shot_loading')
                : t('app_shot_window_count', { count: sources.length })}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={isLoading || selectedSourceId !== null || disabled}
              onClick={() => void loadSources()}
              title={t('app_shot_refresh')}
              aria-label={t('app_shot_refresh')}
            >
              <RefreshCw data-icon="inline-start" aria-hidden />
            </Button>
          </div>

          {error && (
            <div className="px-6 pb-3">
              <Alert variant={isPermissionError ? 'default' : 'destructive'}>
                <CircleAlert aria-hidden />
                <AlertTitle>
                  {isPermissionError ? t('app_shot_permission_title') : t('app_shot_error_title')}
                </AlertTitle>
                <AlertDescription className="flex items-center justify-between gap-3">
                  <span>{errorMessage}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={isLoading
                      || isOpeningSettings
                      || selectedSourceId !== null
                      || disabled}
                    onClick={() => {
                      if (isPermissionError) void openScreenRecordingSettings();
                      else void loadSources();
                    }}
                  >
                    {isOpeningSettings && <LoaderCircle className="animate-spin" aria-hidden />}
                    {isPermissionError && !isOpeningSettings && <Settings aria-hidden />}
                    {isPermissionError ? t('app_shot_open_settings') : t('retry')}
                  </Button>
                </AlertDescription>
              </Alert>
            </div>
          )}

          <ScrollArea className="min-h-0 flex-1 px-6 pb-6">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {isLoading && Array.from({ length: 6 }, (_, index) => (
                <div key={index} className="flex flex-col gap-2 rounded-lg border border-border p-2">
                  <Skeleton className="aspect-video w-full" />
                  <div className="flex items-center gap-2 px-1 pb-1">
                    <Skeleton className="size-5 shrink-0" />
                    <Skeleton className="h-3.5 w-2/3" />
                  </div>
                </div>
              ))}

              {!isLoading && sources.map((source) => (
                <Button
                  key={source.id}
                  type="button"
                  variant="outline"
                  disabled={selectedSourceId !== null || disabled}
                  className="h-auto min-w-0 flex-col items-stretch gap-2 p-2 text-left"
                  onClick={() => void selectSource(source)}
                  aria-label={t('app_shot_capture_window', {
                    title: source.title || t('app_shot_untitled_window'),
                  })}
                >
                  <span className="relative flex aspect-video w-full items-center justify-center overflow-hidden rounded-md bg-muted text-muted-foreground">
                    {source.previewDataUrl ? (
                      <img
                        src={source.previewDataUrl}
                        alt=""
                        aria-hidden
                        draggable={false}
                        className="size-full object-contain"
                      />
                    ) : (
                      <Monitor data-icon="inline-start" aria-hidden />
                    )}
                    {selectedSourceId === source.id && (
                      <span className="absolute inset-0 flex items-center justify-center bg-background/75">
                        <LoaderCircle className="animate-spin" data-icon="inline-start" aria-hidden />
                      </span>
                    )}
                  </span>
                  <span className="flex min-w-0 items-center gap-2 px-1 pb-1">
                    {source.appIconDataUrl ? (
                      <img
                        src={source.appIconDataUrl}
                        alt=""
                        aria-hidden
                        draggable={false}
                        className="size-5 shrink-0 object-contain"
                      />
                    ) : (
                      <Monitor data-icon="inline-start" aria-hidden />
                    )}
                    <span className="min-w-0 flex-1 truncate">
                      {source.title || t('app_shot_untitled_window')}
                    </span>
                  </span>
                </Button>
              ))}
            </div>

            {!isLoading && !error && sources.length === 0 && (
              <EmptyState
                title={t('app_shot_empty')}
                description={t('app_shot_empty_description')}
              />
            )}
          </ScrollArea>
        </div>
      </DialogContent>
    </Dialog>
  );
}
