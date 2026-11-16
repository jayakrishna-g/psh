export type WorkspaceSessionCommand = '/workspace';

export type WorkspaceSessionIdentityInput = {
  workspaceLabel?: string | null;
  workspacePath?: string | null;
  workspaceId?: string | null;
  chatId?: string | null;
  runtimeUrl?: string | null;
  runtimeReady?: boolean;
  hasChat?: boolean;
};

export type WorkspaceSessionIdentityModel = {
  label: string;
  title: string;
  command: WorkspaceSessionCommand | null;
};

function clean(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function workspaceBasename(path: string | null | undefined): string | null {
  const trimmed = clean(path);
  if (!trimmed) return null;
  const normalized = trimmed.replace(/[\\/]+$/, '');
  return normalized.split(/[\\/]/).filter(Boolean).pop() ?? trimmed;
}

export function workspaceSessionLabel(input: WorkspaceSessionIdentityInput): string | null {
  return clean(input.workspaceLabel) || workspaceBasename(input.workspacePath) || clean(input.workspaceId);
}

export function buildWorkspaceSessionIdentityModel(
  input: WorkspaceSessionIdentityInput,
): WorkspaceSessionIdentityModel | null {
  const label = workspaceSessionLabel(input);
  if (!label) return null;

  const workspacePath = clean(input.workspacePath);
  const workspaceId = clean(input.workspaceId);
  const chatId = clean(input.chatId);
  const runtimeUrl = clean(input.runtimeUrl);
  const hasChat = input.hasChat ?? Boolean(chatId);

  const lines = [
    `Workspace: ${label}`,
    workspacePath ? `Path: ${workspacePath}` : null,
    workspaceId ? `Workspace ID: ${workspaceId}` : null,
    chatId ? `Chat ID: ${chatId}` : null,
    runtimeUrl ? `Runtime: ${runtimeUrl}` : null,
  ].filter((line): line is string => Boolean(line));

  return {
    label,
    title: lines.join('\n'),
    command: input.runtimeReady && hasChat && workspaceId ? '/workspace' : null,
  };
}

export function formatWorkspaceSessionStatusLine(input: WorkspaceSessionIdentityInput): string {
  const model = buildWorkspaceSessionIdentityModel(input);
  if (!model) return 'Workspace: not registered';

  const workspaceId = clean(input.workspaceId);
  const chatId = clean(input.chatId);
  const runtimeUrl = clean(input.runtimeUrl);
  const parts = [
    `Workspace: ${model.label}`,
    workspaceId ? `Workspace ID: ${workspaceId}` : null,
    chatId ? `Chat: ${chatId}` : null,
    runtimeUrl ? `Runtime: ${runtimeUrl}` : null,
  ].filter((part): part is string => Boolean(part));

  return parts.join(' | ');
}
