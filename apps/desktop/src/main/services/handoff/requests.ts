import type {
  HandoffEndpoint,
  HandoffPreflightRequest,
  HandoffStartRequest,
} from '../../../shared/handoff-types.js';
import type { SpaceRuntimeOwner } from '../../../shared/space-types.js';

// Renderer input is validated here before it reaches the hand-off service.

function record(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== 'object') throw new Error(`${name} is required.`);
  return value as Record<string, unknown>;
}

function text(input: Record<string, unknown>, key: string, max = 4096): string {
  const value = input[key];
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${key} is required.`);
  return value.trim();
}

function generation(input: Record<string, unknown>, name: string): number {
  const value = input.generation;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} generation is invalid.`);
  }
  return value;
}

function endpoint(value: unknown, name: string): HandoffEndpoint {
  const input = record(value, name);
  return { spaceId: text(input, 'spaceId', 200), runtimeUrl: text(input, 'runtimeUrl'), generation: generation(input, name) };
}

function owner(value: unknown): SpaceRuntimeOwner {
  const input = record(value, 'owner');
  return { accountId: text(input, 'accountId', 256), runtimeUrl: text(input, 'runtimeUrl'), generation: generation(input, 'owner') };
}

export function parsePreflightRequest(value: unknown): HandoffPreflightRequest {
  const input = record(value, 'Hand-off request');
  const source = record(input.source, 'source');
  return {
    accountId: text(input, 'accountId', 256),
    source: { ...endpoint(source, 'source'), workspaceId: text(source, 'workspaceId', 200) },
    target: endpoint(input.target, 'target'),
  };
}

export function parseStartRequest(value: unknown): HandoffStartRequest {
  const input = record(value, 'Hand-off request');
  const source = record(input.source, 'source');
  return {
    handoffId: text(input, 'handoffId', 200),
    owner: owner(input.owner),
    source: {
      ...endpoint(source, 'source'),
      workspaceId: text(source, 'workspaceId', 200),
      chatId: text(source, 'chatId', 200),
    },
    target: endpoint(input.target, 'target'),
    archiveSource: input.archiveSource !== false,
  };
}

export function parseCancelRequest(value: unknown): string {
  return text(record(value, 'Hand-off cancel request'), 'handoffId', 200);
}
