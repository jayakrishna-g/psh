/**
 * Artifact chats start on the New Chat page, which shows what the chat is for
 * (`artifact-intent.ts`) by the composer. Once the page has made the chat,
 * `artifactChatPrompt` gets the artifact ready in it and words the first
 * message: a fork or a copy of a share goes straight into the new chat, and
 * an edit hands the artifact to it, so the chat's Artifacts panel shows the
 * file the agent works on. The message names the artifact, its kind and its
 * bundled skill, so the agent goes straight to the right format; it is an
 * ordinary, visible message (the chat shows its instructions as a chip).
 */

import { cloneSharedArtifact, fetchArtifact, forkArtifact, updateArtifact } from 'cairnly-runtime-bindings/api';
import type { ArtifactSummary } from 'cairnly-runtime-bindings/types';

import type { DesktopChatTarget } from '@/lib/desktop-stream-manager';
import type { ArtifactIntent } from './artifact-intent';
import { artifactIntentParam } from './artifact-intent';
import { artifactCreationPrompt, artifactEditPrompt, artifactForkPrompt } from './artifact-kinds';

export type ArtifactChatContext = {
  /** The runtime holding the user's own artifacts (the local one); forks and edits happen there. */
  artifactRuntimeUrl: string | null;
  /** The title a fork starts with, e.g. "Copy of AI Day". */
  forkTitle: (title: string) => string;
};

/** A fork or edit asked of a chat on another machine than the user's artifacts. */
export class ArtifactRuntimeMismatchError extends Error {}

// The artifact made ready for a chat, by intent and chat, so a retried send
// (the same chat, perhaps reworded) never forks or copies twice.
const prepared = new Map<string, Promise<ArtifactSummary>>();

type ChangeIntent = Exclude<ArtifactIntent, { mode: 'create' }>;

async function prepare(
  intent: ChangeIntent,
  target: DesktopChatTarget,
  context: ArtifactChatContext,
): Promise<ArtifactSummary> {
  const into = { workspaceId: target.workspaceId, chatId: target.chatId };
  if (intent.mode === 'remix') return await cloneSharedArtifact(target.runtimeUrl, intent.shareId, into);
  if (target.runtimeUrl !== context.artifactRuntimeUrl) throw new ArtifactRuntimeMismatchError();
  if (intent.mode === 'edit') return await updateArtifact(target.runtimeUrl, intent.artifactId, into);
  const original = await fetchArtifact(target.runtimeUrl, intent.artifactId);
  return await forkArtifact(target.runtimeUrl, intent.artifactId, { title: context.forkTitle(original.title), into });
}

/** The first message of the artifact chat `target`, the artifact made ready in it first. */
export async function artifactChatPrompt(
  intent: ArtifactIntent,
  request: string,
  target: DesktopChatTarget,
  context: ArtifactChatContext,
): Promise<string> {
  if (intent.mode === 'create') return artifactCreationPrompt(intent.category, request);
  const key = `${artifactIntentParam(intent)}|${target.runtimeUrl}|${target.chatId}`;
  let artifact = prepared.get(key);
  if (!artifact) {
    artifact = prepare(intent, target, context);
    prepared.set(key, artifact);
    // A failed attempt can be retried.
    artifact.catch(() => prepared.delete(key));
  }
  const ready = await artifact;
  return intent.mode === 'edit' ? artifactEditPrompt(ready, request) : artifactForkPrompt(ready, request);
}
