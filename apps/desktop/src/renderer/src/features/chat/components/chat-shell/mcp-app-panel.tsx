import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  CircleAlertIcon,
  ExternalLinkIcon,
  LoaderIcon,
  RefreshCwIcon,
  XIcon,
} from 'lucide-react';
import {
  AppBridge,
  AppFrame,
  type McpUiHostContext,
} from '@mcp-ui/client';
import type {
  CallToolRequest,
  CallToolResult,
  ReadResourceRequest,
  ReadResourceResult,
} from '@modelcontextprotocol/sdk/types.js';
import { runtimeJson } from 'cairnly-runtime-bindings/api';
import { Button } from '@/ui/button';
import { cn } from '@/lib/utils';
import {
  useMcpAppPanelStore,
  type McpAppTarget,
} from '@/features/chat/state/mcp-app-panel-store';

type RuntimeMcpAppResourceResponse = {
  html: string;
  uri: string;
  server_id: string;
  workspace_id?: string | null;
};

type McpAppToolResult = CallToolResult;
type McpAppCallToolParams = CallToolRequest['params'];
type McpAppReadResourceParams = ReadResourceRequest['params'];
type McpAppReadResourceResult = ReadResourceResult;
type McpAppDisplayMode = 'inline' | 'fullscreen';

type McpAppPanelProps = {
  chatId: string;
  runtimeUrl: string | null;
  workspaceId: string;
  onClose?: () => void;
};

async function readMcpAppResource(
  runtimeUrl: string,
  workspaceId: string,
  target: McpAppTarget,
  request: McpAppReadResourceParams,
): Promise<McpAppReadResourceResult> {
  const searchParams = new URLSearchParams({
    uri: request.uri,
    server_id: target.serverAlias,
    workspace_id: workspaceId,
  });
  const resource = await runtimeJson<RuntimeMcpAppResourceResponse>(
    runtimeUrl,
    `/api/mcp-apps/resource?${searchParams.toString()}`,
  );
  return {
    contents: [
      {
        uri: resource.uri,
        mimeType: 'text/html;profile=mcp-app',
        text: resource.html,
      },
    ],
  };
}

async function callMcpAppTool(
  runtimeUrl: string,
  workspaceId: string,
  chatId: string,
  target: McpAppTarget,
  params: McpAppCallToolParams,
): Promise<McpAppToolResult> {
  return runtimeJson<McpAppToolResult>(
    runtimeUrl,
    '/api/mcp-apps/tool-call',
    {
      method: 'POST',
      body: {
        server_id: target.serverAlias,
        tool_name: params.name,
        arguments: params.arguments ?? {},
        workspace_id: workspaceId,
        chat_id: chatId,
      },
    },
  );
}

function parseMcpAppToolResult(
  output: string | undefined,
  isError: boolean | undefined,
): McpAppToolResult | undefined {
  if (output == null) return undefined;
  try {
    const parsed = JSON.parse(output) as unknown;
    if (
      parsed &&
      typeof parsed === 'object' &&
      Array.isArray((parsed as { content?: unknown }).content)
    ) {
      return parsed as McpAppToolResult;
    }
    return {
      content: [{ type: 'text', text: output }],
      structuredContent: parsed,
      isError,
    } as McpAppToolResult;
  } catch {
    return {
      content: [{ type: 'text', text: output }],
      isError,
    } as McpAppToolResult;
  }
}

function parseMcpAppToolInput(args: string | undefined): Record<string, unknown> | undefined {
  if (args == null || args.trim() === '') return undefined;
  try {
    const parsed = JSON.parse(args) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Tool call args are expected to be JSON; ignore malformed partials.
  }
  return undefined;
}

function createMcpAppHostContext(displayMode: McpAppDisplayMode): McpUiHostContext {
  const isFullscreen = displayMode === 'fullscreen';
  return {
    displayMode,
    availableDisplayModes: ['inline', 'fullscreen'],
    platform: 'desktop',
    userAgent: 'Cairnly Desktop',
    locale: navigator.language || 'en-US',
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    containerDimensions: {
      maxWidth: isFullscreen ? window.innerWidth : 1100,
      maxHeight: isFullscreen ? window.innerHeight : 760,
    },
    deviceCapabilities: {
      touch: navigator.maxTouchPoints > 0,
      hover: window.matchMedia?.('(hover: hover)').matches ?? true,
    },
  };
}

function createMcpAppBridge(
  hostContext: McpUiHostContext,
  handlers: {
    onCallTool: (params: McpAppCallToolParams) => Promise<McpAppToolResult>;
    onReadResource: (params: McpAppReadResourceParams) => Promise<McpAppReadResourceResult>;
    onOpenLink: (params: { url: string }) => Promise<Record<string, unknown>>;
    onRequestDisplayMode: (mode: string) => Promise<{ mode: McpAppDisplayMode }>;
  },
): AppBridge {
  const bridge = new AppBridge(
    null,
    { name: 'Cairnly Desktop', version: '1.0.0' },
    {
      openLinks: {},
      serverTools: {},
      serverResources: {},
      logging: {},
    },
    { hostContext },
  );

  bridge.oncalltool = async (params) => handlers.onCallTool(params);
  bridge.onreadresource = async (params) => handlers.onReadResource(params);
  bridge.onopenlink = async (params) => handlers.onOpenLink(params);
  bridge.onrequestdisplaymode = async ({ mode }) => handlers.onRequestDisplayMode(mode);
  bridge.onloggingmessage = (params) => {
    const logger = params.logger ?? 'app';
    const prefix = `[mcp-app:${logger}]`;
    if (params.level === 'error' || params.level === 'critical') {
      console.error(prefix, params.data);
    } else if (params.level === 'warning') {
      console.warn(prefix, params.data);
    } else {
      console.debug(prefix, params.data);
    }
  };

  return bridge;
}

function allowFullscreenForFrames(root: HTMLElement | null): void {
  if (!root) return;
  for (const iframe of root.querySelectorAll('iframe')) {
    iframe.setAttribute('allowfullscreen', 'true');
    iframe.setAttribute('allow', allowWithFullscreen(iframe.getAttribute('allow')));
    iframe.allowFullscreen = true;
  }
}

function allowWithFullscreen(current: string | null): string {
  const permissions = new Set(
    (current ?? '')
      .split(';')
      .map((item) => item.trim())
      .filter(Boolean),
  );
  permissions.add('fullscreen');
  return Array.from(permissions).join('; ');
}

export function McpAppPanel({
  chatId,
  runtimeUrl,
  workspaceId,
  onClose,
}: McpAppPanelProps) {
  const { t } = useTranslation('chat');
  const target = useMcpAppPanelStore((state) => state.targetsByChatId[chatId] ?? null);
  const clearTarget = useMcpAppPanelStore((state) => state.clearTarget);
  const sandboxProxyUrl = useMemo(
    () => new URL('sandbox_proxy.html', window.location.href),
    [],
  );
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [displayMode, setDisplayMode] = useState<McpAppDisplayMode>('inline');
  const [rendererError, setRendererError] = useState<Error | null>(null);
  const [resourceHtml, setResourceHtml] = useState<string | null>(null);
  const [resourceError, setResourceError] = useState<Error | null>(null);
  const [initialized, setInitialized] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const displayModeRef = useRef(displayMode);
  useEffect(() => {
    displayModeRef.current = displayMode;
  }, [displayMode]);
  const toolResult = useMemo(
    () => parseMcpAppToolResult(target?.toolOutput, target?.isError),
    [target?.isError, target?.toolOutput],
  );
  const toolInput = useMemo(
    () => parseMcpAppToolInput(target?.toolArgs),
    [target?.toolArgs],
  );
  useEffect(() => {
    setRendererError(null);
    setResourceError(null);
    setResourceHtml(null);
    setInitialized(false);
    setDisplayMode('inline');
    setRetryNonce(0);
  }, [target?.openSequence]);
  useEffect(() => {
    if (!runtimeUrl || !target) return;
    let cancelled = false;
    setResourceError(null);
    setResourceHtml(null);
    void readMcpAppResource(runtimeUrl, workspaceId, target, { uri: target.resourceUri })
      .then((result) => {
        if (cancelled) return;
        const content = result.contents[0];
        const html = content && 'text' in content ? content.text : null;
        if (!html) {
          throw new Error(t('mcp_app_empty_resource'));
        }
        setResourceHtml(html);
      })
      .catch((error) => {
        if (cancelled) return;
        setResourceError(error instanceof Error ? error : new Error(String(error)));
      });
    return () => {
      cancelled = true;
    };
  }, [retryNonce, runtimeUrl, target, workspaceId, t]);
  useEffect(() => {
    const root = hostRef.current;
    if (!root) return;
    allowFullscreenForFrames(root);
    const observer = new MutationObserver(() => allowFullscreenForFrames(root));
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [target?.openSequence, retryNonce]);
  const handleReadResource = useCallback(
    async (params: McpAppReadResourceParams) => {
      if (!runtimeUrl || !target) {
        throw new Error(t('mcp_app_resource_runtime_unavailable'));
      }
      return readMcpAppResource(runtimeUrl, workspaceId, target, params);
    },
    [runtimeUrl, target, workspaceId, t],
  );
  const handleCallTool = useCallback(
    async (params: McpAppCallToolParams) => {
      if (!runtimeUrl || !target) {
        throw new Error(t('mcp_app_tool_runtime_unavailable'));
      }
      return callMcpAppTool(runtimeUrl, workspaceId, chatId, target, params);
    },
    [chatId, runtimeUrl, target, workspaceId, t],
  );
  const handleClose = useCallback(() => {
    clearTarget(chatId);
    onClose?.();
  }, [chatId, clearTarget, onClose]);
  const handleOpenLink = useCallback(async ({ url }: { url: string }) => {
    window.open(url, '_blank', 'noopener,noreferrer');
    return {};
  }, []);
  const handleRequestDisplayMode = useCallback(
    async (mode: string): Promise<{ mode: McpAppDisplayMode }> => {
      if (mode === 'inline' || mode === 'fullscreen') {
        setDisplayMode(mode);
        return { mode };
      }
      return { mode: displayModeRef.current };
    },
    [],
  );
  const hostContext = useMemo(
    () => createMcpAppHostContext(displayMode),
    [displayMode],
  );
  const appBridge = useMemo(
    () => createMcpAppBridge(createMcpAppHostContext(displayModeRef.current), {
      onCallTool: handleCallTool,
      onReadResource: handleReadResource,
      onOpenLink: handleOpenLink,
      onRequestDisplayMode: handleRequestDisplayMode,
    }),
    [handleCallTool, handleOpenLink, handleReadResource, handleRequestDisplayMode],
  );
  useEffect(() => {
    if (!initialized) return;
    appBridge.setHostContext(hostContext);
  }, [appBridge, hostContext, initialized]);

  return (
    <div
      className={cn(
        'flex h-full min-h-0 flex-col bg-background',
        displayMode === 'fullscreen' && 'fixed inset-0 z-50',
      )}
    >
      <div className="flex h-12 shrink-0 items-center gap-3 border-b border-border/60 px-3">
        <ExternalLinkIcon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium text-foreground">
            {target?.serverAlias ?? t('interactive_result')}
          </div>
          <div className="truncate font-mono text-xs text-muted-foreground">
            {target?.resourceUri ?? t('interactive_result_empty_hint')}
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0"
          aria-label={t('close_interactive_result')}
          onClick={handleClose}
        >
          <XIcon className="h-3.5 w-3.5" />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden bg-background">
        {!target ? (
          <McpAppState
            kind="empty"
            title={t('no_interactive_result_selected')}
            detail={t('interactive_result_render_hint')}
          />
        ) : !runtimeUrl ? (
          <McpAppState
            kind="error"
            title={t('runtime_unavailable')}
            detail={t('runtime_url_not_ready')}
          />
        ) : resourceError || rendererError ? (
          <McpAppState
            kind="error"
            title={t('could_not_render_interactive_result')}
            detail={(resourceError ?? rendererError)?.message}
            onRetry={() => {
              setResourceError(null);
              setRendererError(null);
              setInitialized(false);
              setRetryNonce((current) => current + 1);
            }}
          />
        ) : !resourceHtml ? (
          <McpAppState kind="loading" title={t('loading_interactive_result')} />
        ) : (
          <div
            ref={hostRef}
            className="mcp-app-host h-full min-h-0 w-full overflow-hidden bg-white [&>div]:h-full [&>div]:min-h-0 [&_iframe]:h-full! [&_iframe]:w-full!"
          >
            <AppFrame
              key={`${target.openSequence}:${retryNonce}`}
              sandbox={{ url: sandboxProxyUrl }}
              html={resourceHtml}
              appBridge={appBridge}
              toolInput={toolInput}
              toolResult={toolResult}
              onInitialized={() => {
                setInitialized(true);
              }}
              onError={(error) => {
                setRendererError(error);
              }}
            />
          </div>
        )}
      </div>
    </div>
  );
}

function McpAppState({
  kind,
  title,
  detail,
  onRetry,
}: {
  kind: 'empty' | 'loading' | 'error';
  title: string;
  detail?: string;
  onRetry?: () => void;
}) {
  const { t } = useTranslation('chat');
  return (
    <div className="flex h-full min-h-80 items-center justify-center p-8 text-center">
      <div className="max-w-md space-y-3">
        <div
          className={cn(
            'mx-auto flex h-10 w-10 items-center justify-center rounded-full border',
            kind === 'error'
              ? 'border-destructive/20 bg-destructive/10 text-destructive'
              : 'border-primary/20 bg-primary/10 text-primary',
          )}
        >
          {kind === 'error' ? (
            <CircleAlertIcon className="h-4 w-4" />
          ) : kind === 'loading' ? (
            <LoaderIcon className="h-4 w-4 animate-spin" />
          ) : (
            <ExternalLinkIcon className="h-4 w-4" />
          )}
        </div>
        <div>
          <p className="text-sm font-medium text-foreground">{title}</p>
          {detail && (
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              {detail}
            </p>
          )}
        </div>
        {onRetry && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 gap-1.5 text-xs"
            onClick={onRetry}
          >
            <RefreshCwIcon className="h-3.5 w-3.5" />
            {t('retry')}
          </Button>
        )}
      </div>
    </div>
  );
}
