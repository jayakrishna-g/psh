import React, { memo, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ui/collapsible';
import {
  formatToolDiffStat,
  formatToolLabel,
} from 'cairnly-runtime-bindings/tool-labels';
import { useToolLabelLocale } from '@/features/chat/hooks/use-tool-label-locale';
import { ToolRow } from './tool-ui/tool-row';
import { ToolRowMeta } from './tool-ui/tool-row-meta';
import { ToolCallDetails } from './tool-ui/tool-details';
import { stripCommandResultHeader, textWithImages } from './tool-ui/tool-kind';
import { buildToolRowModel } from './tool-ui/tool-row-model';

type ToolCallPanelProps = {
  id: string;
  name: string;
  args: string;
  state: 'started' | 'running' | 'completed' | 'error' | 'aborted';
  output?: string;
  isError?: boolean;
  isOpen: boolean;
  onToggle: (id: string) => void;
  isActive: boolean;
  /** Auto mode is checking this call before it runs. */
  reviewing?: boolean;
};

/**
 * Tool-call accordion. The row says what the call did — tense-aware verb, the
 * file / command / query it acted on, and trailing facts (diffstat, result
 * count, exit code, failure). While the call is in flight (``started`` /
 * ``running``) the label shimmers, and while auto mode reviews it the verb
 * reads "Reviewing". Opening it shows a view shaped like the tool's work
 * (diff, file excerpt, search hits, todos) or its raw arguments and result.
 */
export const ToolCallPanel = memo(function ToolCallPanel({
  id,
  name,
  args,
  state,
  output,
  isError,
  isOpen,
  onToggle,
  isActive,
  reviewing = false,
}: ToolCallPanelProps) {
  const { t } = useTranslation('chat');
  // Labels follow the app language so a Chinese transcript reads Chinese end
  // to end instead of English verbs in Chinese sentences.
  const locale = useToolLabelLocale();
  const label = useMemo(
    () => formatToolLabel(name, args, state, locale),
    [name, args, state, locale],
  );
  const streamingDiff = useMemo(() => formatToolDiffStat(name, args), [name, args]);
  const model = useMemo(
    () => buildToolRowModel({ name, args, state, output, isError, label, streamingDiff }),
    [name, args, state, output, isError, label, streamingDiff],
  );
  // A call cut off mid-turn is settled to `aborted` at the stream layer, so
  // in-flight styling can key on the call state alone.
  const isInFlight = state === 'started' || state === 'running';

  // JSON formatting can be several milliseconds for large tool payloads.
  // Closed panels do not render the payload, so defer the work until the user
  // opens one and retain the result while unrelated parent stream frames occur.
  const formattedArgs = useMemo(
    () => (isOpen && args ? formatJson(args) : undefined),
    [args, isOpen],
  );
  const truncatedOutput = useMemo(() => {
    if (!isOpen || output === undefined) return undefined;
    // A command's status line is already on its row, as in the live terminal;
    // a result carrying images (view_artifact's screenshot) shows as text first.
    const formattedOutput = textWithImages(output) ?? formatJson(
      model.kind === 'command' ? stripCommandResultHeader(output) : output,
    );
    return formattedOutput.length > 4000
      ? `${formattedOutput.substring(0, 4000)}...`
      : formattedOutput;
  }, [isOpen, model.kind, output]);

  return (
    <Collapsible open={isOpen} onOpenChange={() => onToggle(id)}>
      <div className="animate-tool-call-enter">
        <CollapsibleTrigger
          render={
            <ToolRow
              kind={model.kind}
              verb={reviewing ? t('tool_reviewing') : model.verb}
              title={reviewing ? t('auto_reviewer_reviewing') : undefined}
              target={model.target}
              command={model.command}
              server={model.server}
              meta={<ToolRowMeta model={model} />}
              inFlight={isInFlight}
              failed={model.failed}
              active={isActive}
              expandable={Boolean(args) || output !== undefined}
            />
          }
        />
        <CollapsibleContent>
          <ToolCallDetails
            kind={model.kind}
            name={name}
            args={args}
            output={output}
            isError={isError}
            formattedArgs={formattedArgs}
            formattedOutput={truncatedOutput}
          />
        </CollapsibleContent>
      </div>
    </Collapsible>
  );
});

function formatJson(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}
