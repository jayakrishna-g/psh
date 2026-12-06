import { memo } from 'react';
import { ExternalLinkIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { McpAppInfo } from 'cairnly-runtime-bindings/types';
import { Button } from '@/ui/button';

type McpAppCalloutProps = {
  mcpApp: McpAppInfo;
  toolName: string;
  toolArgs?: string;
  toolOutput?: string;
  isError?: boolean;
  onOpen?: (
    resourceUri: string,
    serverAlias: string,
    toolName: string,
    toolOutput?: string,
    isError?: boolean,
    toolArgs?: string,
  ) => void;
};

export const McpAppCallout = memo(function McpAppCallout({
  mcpApp,
  toolName,
  toolArgs,
  toolOutput,
  isError,
  onOpen,
}: McpAppCalloutProps) {
  const { t } = useTranslation('chat');
  const serverAlias = mcpApp.serverId || toolName;

  return (
    <div className="mt-1.5 flex max-w-2xl flex-wrap items-center justify-between gap-2 rounded-md border border-primary/20 bg-primary/5 px-2.5 py-2 text-xs">
      <div className="min-w-0">
        <div className="font-medium text-foreground">{t('interactive_result')}</div>
        <code
          className="block max-w-[min(36rem,70vw)] truncate text-muted-foreground"
          title={mcpApp.resourceUri}
        >
          {mcpApp.resourceUri}
        </code>
      </div>
      {onOpen && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 shrink-0 gap-1.5 px-2 text-xs"
          onClick={() => onOpen(mcpApp.resourceUri, serverAlias, toolName, toolOutput, isError, toolArgs)}
        >
          <ExternalLinkIcon className="h-3.5 w-3.5" />
          {t('open')}
        </Button>
      )}
    </div>
  );
});
