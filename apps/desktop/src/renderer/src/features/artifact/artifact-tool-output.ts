/**
 * Artifacts the agent touched in one assistant message, read from its tool calls.
 *
 * An artifact is a file in the runtime data dir's `artifacts/` folder.
 * `create_artifact` writes and registers one, returning `{status, artifact_id,
 * kind, title, path, ...}` with the file's absolute path (see the runtime's
 * ArtifactsCapability); after that the agent edits the file by that path with
 * its ordinary file tools. Live, the renderer receives tool output as compact
 * JSON; reloaded history stores Python's `json.dumps`. Both parse the same way.
 *
 * Pure (no React, no aliases) so node:test can import it directly.
 */

import type { ArtifactKind } from 'cairnly-runtime-bindings/types';

import { ARTIFACT_KINDS } from './artifact-kinds';

/** The name of the folder that holds artifact files. */
export const ARTIFACTS_DIR = 'artifacts';

export const ARTIFACT_CREATE_TOOL = 'create_artifact';

/** Puts an image or font into an artifact's `assets/`, so its view must reload them. */
export const ARTIFACT_ASSET_TOOL = 'add_artifact_asset';

/** File tools whose `path` argument can rewrite an artifact file. */
export const FILE_WRITE_TOOLS: ReadonlySet<string> = new Set(['write', 'edit', 'write_file', 'edit_file', 'hashline_edit']);

export type ArtifactToolResult = {
  artifactId: string;
  kind: ArtifactKind;
  /** An `html` artifact made as a report (shown as a document). */
  report?: boolean;
  title: string;
  /** The file's absolute path, `/` separated. */
  path: string;
};

type ToolCallLike = {
  id?: string;
  name: string;
  state: string;
  args?: string;
  output?: string;
  isError?: boolean;
};

function succeeded(call: ToolCallLike): boolean {
  return call.state === 'completed' && !call.isError;
}

function parseObject(text: string | undefined): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** File names an artifact's file has (`.md`, `.plan.md`, `.html`, `.jsx`, `.slides.jsx`, `.poster.jsx`). */
const ARTIFACT_FILE = /\.(?:md|html|jsx|tsx)$/i;

/**
 * The path, `/` separated, when it names an artifact's file: an absolute
 * `…/artifacts/<folder>/<file>` (each artifact is a folder, its file beside
 * its `assets/`); else null. Relative paths resolve inside the workspace,
 * where no artifact lives.
 */
export function artifactFilePath(path: string): string | null {
  const normalized = path.replaceAll('\\', '/');
  const absolute = normalized.startsWith('/') || /^[a-z]:\//i.test(normalized);
  const segments = normalized.split('/');
  const file = segments.at(-1);
  if (!absolute || !file || !ARTIFACT_FILE.test(file) || !segments.at(-2) || segments.at(-3) !== ARTIFACTS_DIR) {
    return null;
  }
  return normalized;
}

/** The artifact `create_artifact` created; null for any other call or a failed one. */
export function parseArtifactToolCall(call: ToolCallLike): ArtifactToolResult | null {
  if (call.name !== ARTIFACT_CREATE_TOOL || !succeeded(call)) return null;
  const result = parseObject(call.output);
  if (!result || typeof result.artifact_id !== 'string') return null;
  if (typeof result.kind !== 'string' || !ARTIFACT_KINDS.has(result.kind)) return null;
  if (typeof result.path !== 'string' || !result.path) return null;
  return {
    artifactId: result.artifact_id,
    kind: result.kind as ArtifactKind,
    ...(result.report === true ? { report: true } : {}),
    title: typeof result.title === 'string' ? result.title : result.artifact_id,
    path: result.path.replaceAll('\\', '/'),
  };
}

function writeTarget(call: ToolCallLike): string | null {
  if (!FILE_WRITE_TOOLS.has(call.name)) return null;
  const args = parseObject(call.args);
  const path = args?.path ?? args?.file_path;
  return typeof path === 'string' ? artifactFilePath(path) : null;
}

/** The artifact file a completed file write or edit touched, else null. */
export function artifactFileEditPath(call: ToolCallLike): string | null {
  return succeeded(call) ? writeTarget(call) : null;
}

/** The artifact file a file write or edit still running is changing, else null. */
export function artifactFileWritingPath(call: ToolCallLike): string | null {
  return call.state === 'completed' ? null : writeTarget(call);
}

/**
 * For a completed `add_artifact_asset` call: the artifact's file when the call
 * named it by path, '' when it named it by id; null for any other call.
 */
export function artifactAssetTarget(call: ToolCallLike): string | null {
  if (call.name !== ARTIFACT_ASSET_TOOL || !succeeded(call)) return null;
  const target = parseObject(call.args)?.artifact;
  return (typeof target === 'string' && artifactFilePath(target)) || '';
}

export type ArtifactActivity = {
  /** Artifacts created in the message, in order, with the id of the call that created each. */
  created: Array<ArtifactToolResult & { callId: string }>;
  /** Artifact files edited in the message and not created in it, in first-touched order. */
  edited: string[];
  /** Ids of every artifact-affecting call, so a live view can tell when another lands. */
  callIds: string[];
  /** Artifact files a write or edit still running is changing. */
  writing: string[];
};

type TimelineLike = ReadonlyArray<
  | { kind: 'activity-group'; steps: ReadonlyArray<{ kind: string; item?: ToolCallLike }> }
  | { kind: string }
>;

export function artifactActivity(timeline: TimelineLike): ArtifactActivity {
  const created = new Map<string, ArtifactToolResult & { callId: string }>();
  const edited = new Set<string>();
  const callIds: string[] = [];
  const writing = new Set<string>();
  for (const entry of timeline) {
    if (entry.kind !== 'activity-group' || !('steps' in entry)) continue;
    for (const part of entry.steps) {
      if (part.kind !== 'tool-call' || !part.item) continue;
      const call = part.item;
      const writingPath = artifactFileWritingPath(call);
      if (writingPath) writing.add(writingPath);
      const result = parseArtifactToolCall(call);
      // Adding an asset edits the artifact too: its view reloads the assets.
      const editPath = result ? null : (artifactFileEditPath(call) ?? artifactAssetTarget(call));
      if (!result && editPath === null) continue;
      const callId = call.id ?? `call-${callIds.length}`;
      callIds.push(callId);
      if (result) created.set(result.path, { ...result, callId });
      else if (editPath) edited.add(editPath);
    }
  }
  return {
    created: [...created.values()],
    edited: [...edited].filter((path) => !created.has(path)),
    callIds,
    writing: [...writing],
  };
}
