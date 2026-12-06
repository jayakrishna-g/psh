import type { ContentPart } from 'cairnly-runtime-bindings/structured';

export type ToolCallPart = Extract<ContentPart, { type: 'tool_call' }>;

export type ToolOutputDisplay = {
  output: string;
  isError?: boolean;
  mcpApp?: ToolCallPart['mcpApp'];
};

function findToolResult(parts: ContentPart[], callId: string): Extract<ContentPart, { type: 'tool_result' }> | null {
  for (const part of parts) {
    if (part.type === 'tool_result' && part.id === callId) {
      return part;
    }
  }
  return null;
}

export function resolveToolCallOutput(part: ToolCallPart, parts: ContentPart[]): ToolOutputDisplay | null {
  const result = findToolResult(parts, part.id);
  if (result) {
    return {
      output: result.output,
      isError: result.isError,
      mcpApp: result.mcpApp,
    };
  }
  if (part.output || part.mcpApp) {
    return {
      output: part.output ?? '',
      isError: part.isError,
      mcpApp: part.mcpApp,
    };
  }
  return null;
}
