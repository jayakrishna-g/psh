import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { Terminal, TerminalCopyButton } from '@/ui/ai-elements/terminal';
import { TerminalOutput, type TerminalOutputHandle } from './TerminalOutput';

/** Shared command and captured-output sections for foreground and background work. */
export function CommandOutput({ command, output, isStreaming = false, outputClassName, scrollFade = false }: {
  command: string; output: string; isStreaming?: boolean; outputClassName?: string; scrollFade?: boolean;
}) {
  const { t } = useTranslation('chat');
  const outputRef = useRef<TerminalOutputHandle>(null);
  return <div className="min-w-0">
    <Terminal output={command} autoScroll={false} data-terminal-command role="region"
      aria-label={t('terminal_command')} className="rounded-none border-0 bg-transparent text-inherit">
      <div className="flex items-center justify-between gap-2 px-2 pt-1 text-xs text-muted-foreground">
        <span>{t('terminal_command')}</span>
        <TerminalCopyButton className="size-6" disabled={!command && !output}
          getText={() => [command, outputRef.current?.getText()].filter(Boolean).join('\n')}
          title={t('terminal_copy_command_output')} aria-label={t('terminal_copy_command_output')} />
      </div>
      <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-all px-2 pb-2 font-mono text-xs font-normal leading-relaxed">
        <span className="select-none text-muted-foreground/60">$ </span><code>{command || '…'}</code>
      </pre>
    </Terminal>
    <Terminal output={output} isStreaming={isStreaming} autoScroll={false} data-terminal-output role="region"
      aria-label={t('terminal_output')} className={cn('relative rounded-none border-0 bg-transparent text-inherit', outputClassName)}>
      {output ? <TerminalOutput ref={outputRef} output={output} label={t('terminal_output')} scrollFade={scrollFade} />
        : <p className="p-2 font-mono text-xs text-muted-foreground">{t(isStreaming ? 'background_no_output' : 'tool_output_empty')}</p>}
    </Terminal>
  </div>;
}
