export type QuickPromptKind =
  | 'askCairnly'
  | 'explainSelection'
  | 'fixThis'
  | 'writeTests'
  | 'summarizeFile';

export type QuickPromptContext = {
  relativePath?: string | null;
  languageId?: string | null;
  selectedText?: string | null;
  diagnostics?: string[];
};

const MAX_SELECTION_CHARS = 1800;
const MAX_DIAGNOSTICS = 5;

function trimSnippet(value: string | null | undefined): string | null {
  const normalized = value?.trim();
  if (!normalized) {
    return null;
  }
  if (normalized.length <= MAX_SELECTION_CHARS) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_SELECTION_CHARS)}\n…`;
}

function buildSelectionBlock(context: QuickPromptContext): string {
  const selection = trimSnippet(context.selectedText);
  if (!selection) {
    return '';
  }
  const language = context.languageId ?? '';
  return `\n\nSelection:\n\`\`\`${language}\n${selection}\n\`\`\``;
}

function buildDiagnosticsBlock(context: QuickPromptContext): string {
  if (!Array.isArray(context.diagnostics) || context.diagnostics.length === 0) {
    return '';
  }
  const lines = context.diagnostics.slice(0, MAX_DIAGNOSTICS).map((diagnostic) => `- ${diagnostic}`);
  return `\n\nCurrent diagnostics:\n${lines.join('\n')}`;
}

function fileLabel(context: QuickPromptContext): string {
  return context.relativePath ? `\`${context.relativePath}\`` : 'the current workspace';
}

export function buildQuickPrompt(kind: QuickPromptKind, context: QuickPromptContext): string {
  const label = fileLabel(context);
  const selectionBlock = buildSelectionBlock(context);
  const diagnosticsBlock = buildDiagnosticsBlock(context);
  const hasSelection = selectionBlock.length > 0;

  if (kind === 'askCairnly') {
    if (hasSelection) {
      return `Help me with this code from ${label}.${selectionBlock}`;
    }
    if (context.relativePath) {
      return `I’m working in ${label}. Help me figure out the most useful next step.`;
    }
    return '';
  }

  if (kind === 'explainSelection') {
    if (hasSelection) {
      return `Explain this code from ${label} clearly and practically.${selectionBlock}`;
    }
    return `Explain what matters most in ${label}, how it fits into the project, and what I should pay attention to first.`;
  }

  if (kind === 'fixThis') {
    if (hasSelection) {
      return `Help me fix this code in ${label}. Start with the likely root cause, then propose the smallest safe patch.${selectionBlock}${diagnosticsBlock}`;
    }
    if (diagnosticsBlock) {
      return `Help me fix the issues in ${label}. Start from these diagnostics and propose the smallest safe patch.${diagnosticsBlock}`;
    }
    return `Help me find and fix the likely issue in ${label}. Start with the root cause and then propose a minimal patch.`;
  }

  if (kind === 'writeTests') {
    if (hasSelection) {
      return `Write tests for this code in ${label}. Focus on the highest-value cases first.${selectionBlock}`;
    }
    return `Write a focused test plan for ${label}, then add the most important tests first.`;
  }

  return `Summarize ${label}: what it does, the most important dependencies, risky areas, and what I should read next.`;
}
