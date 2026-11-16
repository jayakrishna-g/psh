/**
 * Transcript utilities — UiLine manipulation for stream events.
 *
 * Pure functions for building and updating the transcript line array
 * as runtime stream events arrive.
 */
import type { RuntimeStreamEvent, UiLine } from '../core/types.js';
import { formatSubAgentEventLine } from './sub-agent.js';

export function appendLine(lines: UiLine[], line: UiLine): UiLine[] {
  return [...lines, line];
}

export function sanitizeRuntimeDisplayText(text: string): string {
  return text
    .replace(/\bAGENTS\b/g, 'MODES')
    .replace(/\bAgents\b/g, 'Modes')
    .replace(/\bagents\b/g, 'modes')
    .replace(/\bAGENT\b/g, 'MODE')
    .replace(/\bAgent\b/g, 'Mode')
    .replace(/\bagent\b/g, 'mode');
}

export function ensureAssistantLine(lines: UiLine[], assistantId: string): UiLine[] {
  if (lines.some((line) => line.id === assistantId)) {
    return lines;
  }
  return appendLine(lines, { id: assistantId, kind: 'assistant', text: '' });
}

export function appendAssistantDelta(
  lines: UiLine[],
  assistantId: string,
  delta: string,
): UiLine[] {
  const withAssistant = ensureAssistantLine(lines, assistantId);
  return withAssistant.map((line) =>
    line.id === assistantId
      ? { ...line, text: `${line.text}${delta}` }
      : line,
  );
}

export function removeEmptyAssistantLine(lines: UiLine[], assistantId: string): UiLine[] {
  return lines.filter((line) => line.id !== assistantId || line.text.trim().length > 0);
}

export function applyRuntimeEventToLines(
  lines: UiLine[],
  assistantId: string,
  event: RuntimeStreamEvent,
  nextLineId: (prefix: string) => string,
): UiLine[] {
  if (event.type === 'status' && event.message) {
    return appendLine(lines, { id: nextLineId('status'), kind: 'status', text: sanitizeRuntimeDisplayText(event.message) });
  }
  if (event.type === 'compaction_started') {
    return appendLine(lines, {
      id: nextLineId('status'),
      kind: 'status',
      text: sanitizeRuntimeDisplayText(event.message || 'Compacting context...'),
    });
  }
  if (event.type === 'compaction_finished' && event.message) {
    return appendLine(lines, { id: nextLineId('status'), kind: 'status', text: sanitizeRuntimeDisplayText(event.message) });
  }
  if (event.type === 'text_delta' && typeof event.text === 'string') {
    return appendAssistantDelta(lines, assistantId, event.text);
  }
  if (event.type === 'tool_call') {
    return appendLine(lines, {
      id: nextLineId('tool'),
      kind: 'tool',
      text: `Calling ${event.name || 'tool'} ${event.arguments ? event.arguments : ''}`.trim(),
    });
  }
  if (event.type === 'tool_result') {
    return appendLine(lines, {
      id: nextLineId('tool'),
      kind: 'tool',
      text: `Completed ${event.name || 'tool'}.`,
    });
  }
  if (event.type === 'tool_error') {
    return appendLine(lines, {
      id: nextLineId('error'),
      kind: 'error',
      text: sanitizeRuntimeDisplayText(event.error || 'Tool execution failed.'),
    });
  }
  if (event.type === 'sub_agent_event') {
    const text = formatSubAgentEventLine(event);
    if (!text) {
      return lines;
    }
    return appendLine(lines, {
      id: nextLineId(event.kind === 'task_error' ? 'error' : 'status'),
      kind: event.kind === 'task_error' ? 'error' : 'status',
      text: sanitizeRuntimeDisplayText(text),
    });
  }
  if (event.type === 'error') {
    return appendLine(removeEmptyAssistantLine(lines, assistantId), {
      id: nextLineId('error'),
      kind: 'error',
      text: sanitizeRuntimeDisplayText(event.error || 'Unknown runtime error.'),
    });
  }
  return lines;
}

/**
 * Normalize a submitted prompt — trims whitespace, returns null if empty.
 */
export function normalizeSubmittedPrompt(rawValue: string): string | null {
  const submitted = rawValue.trim();
  return submitted ? submitted : null;
}
