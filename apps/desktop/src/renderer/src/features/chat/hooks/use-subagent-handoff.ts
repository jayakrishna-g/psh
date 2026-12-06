import type { SubAgentTask } from 'cairnly-runtime-bindings/structured';
import { isTerminalSubAgentStatus } from 'cairnly-runtime-bindings/sub-agent';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import { useBackgroundRequest, useLiveSince, useTickingNow } from '../components/message-bubble/tool-ui/background-handoff';
import {
  BACKGROUND_CONTROL_DELAY_MS,
  backgroundCountdownSeconds,
} from '../components/message-bubble/tool-ui/execute-background-status';

/**
 * "Send to background" for a subagent its parent waits for. Like a command,
 * the parent waits only a bounded time: the control appears after a few
 * seconds and counts down to when the Runtime moves the subagent on its own.
 * After that it is in background while it works; the parent hears when it ends.
 */
export function useSubagentHandoff(workspaceId: string, chatId: string | null, task: SubAgentTask | null | undefined) {
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const background = useBackgroundRequest(workspaceId, runtimeUrl, chatId);
  const running = !!task && !isTerminalSubAgentStatus(task.status);
  const canSend = running && !!task?.foreground?.canBackground && !!runtimeUrl && !!chatId && !background.requested && !task?.handedOff;
  const now = useTickingNow(canSend);
  const [liveSince] = useLiveSince(canSend);
  const backgroundAt = task?.foreground?.backgroundAt;
  const send = async () => {
    if (!canSend || !task) return;
    await background.request(task.taskId);
  };
  return {
    send,
    sending: background.sending,
    failed: background.failed,
    showControl: canSend && liveSince != null && now - liveSince >= BACKGROUND_CONTROL_DELAY_MS,
    countdown: canSend ? backgroundCountdownSeconds(backgroundAt != null ? backgroundAt / 1000 : null, now) : null,
    inBackground: running && (!!task?.handedOff || background.requested),
  };
}
