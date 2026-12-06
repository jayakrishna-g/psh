/**
 * What a streaming turn is doing right now, for the status line above the
 * composer. Deliberately coarse — a handful of phases, never the tool's own
 * words — so the line reads as steady progress rather than a feed. Pure:
 * derived from the streaming message's parts plus the live signals that
 * aren't parts.
 */

import type { ContentPart } from 'cairnly-runtime-bindings/structured';
import { pendingInteractionNeed, type PendingInteractionShape } from '@/features/chat/lib/pending-interaction';

type ToolCallPart = Extract<ContentPart, { type: 'tool_call' }>;

export type WorkingPhase =
  /** The model is reasoning. */
  | 'thinking'
  /** The model is writing: the reply, or a tool call's arguments. */
  | 'working'
  /** Tool calls are running, here or (an external call) outside the runtime. */
  | 'tools'
  /** Nothing streaming: a model request is out (turn start, after tools, a retry). */
  | 'waiting'
  /** Paused on the user, who has the agent's questions to answer. */
  | 'answer'
  /** Paused on the user, who has tool calls to approve. */
  | 'approval'
  /** Paused on the user, who has a form an MCP server asked for. */
  | 'input';

export type WorkingPhaseInput = {
  parts: readonly ContentPart[];
  pending: PendingInteractionShape | null;
  retry: { exhausted: boolean } | null;
};

/**
 * A call's arguments have fully arrived. Streamed arguments are a JSON
 * object, so they parse only once complete; a call announced without any
 * (a no-argument tool) is complete from the start.
 */
export function toolArgsComplete(args: string | undefined): boolean {
  const trimmed = (args ?? '').trim();
  if (!trimmed) return true;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

function inFlight(part: ContentPart): part is ToolCallPart {
  return part.type === 'tool_call'
    && (part.state === 'started' || part.state === 'running')
    && part.output === undefined;
}

export function workingPhase({ parts, pending, retry }: WorkingPhaseInput): WorkingPhase {
  // A question, an approval or a form pauses the turn on the user, so the
  // line says what it waits for rather than that tools are running.
  if (pending) return pendingInteractionNeed(pending) ?? (pending.kind === 'elicitation' ? 'input' : 'tools');
  if (retry && !retry.exhausted) return 'waiting';
  // Tools run once the model's response is complete, so a call still being
  // written means the model is generating, even beside finished calls.
  const last = parts[parts.length - 1];
  if (last && inFlight(last) && !toolArgsComplete(last.args)) return 'working';
  if (parts.some((part) => inFlight(part) && toolArgsComplete(part.args))) return 'tools';
  if (last?.type === 'reasoning') return 'thinking';
  if (last?.type === 'text') return 'working';
  return 'waiting';
}

// ── Formatting ───────────────────────────────────────────────────────────────

export function formatElapsed(totalSeconds: number): string {
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** 842 · 1.2k · 38k · 1.4M — compact, tabular-friendly. */
export function formatTokenCount(tokens: number): string {
  if (tokens < 1_000) return String(tokens);
  if (tokens < 10_000) return `${(tokens / 1_000).toFixed(1)}k`;
  if (tokens < 1_000_000) return `${Math.round(tokens / 1_000)}k`;
  return `${(tokens / 1_000_000).toFixed(1)}M`;
}

/** Prefix a figure that is partly or wholly an estimate. */
export function approximate(value: string, estimated: boolean): string {
  return estimated ? `~${value}` : value;
}
