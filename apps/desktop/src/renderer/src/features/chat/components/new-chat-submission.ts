import type { ComposerPreferences } from 'cairnly-runtime-bindings/types';
import type { ScratchComposerSubmission } from '../scratchpad/composer-scratchpad';

export type NewChatSubmissionPayload = {
  prompt: string;
  composerPreferences: ComposerPreferences;
  scratchpad?: ScratchComposerSubmission;
};

export type NewChatSubmissionAttempt = {
  submissionId: string;
  created: boolean;
};

export type NewChatSubmissionTargetScope = Readonly<{
  workspaceId: string | null;
  runtimeUrl: string | null;
}>;

export type NewChatSubmissionOperations<Target> = {
  /** Best-known selection used before asynchronous target allocation. */
  targetScope: NewChatSubmissionTargetScope;
  /** Authoritative workspace/runtime pair returned by target allocation. */
  targetScopeOf: (target: Target) => NewChatSubmissionTargetScope;
  /** Revoke queued setup on a Space/account/connection change, not an admitted stream. */
  isCurrent?: () => boolean;
  createChat: () => Promise<Target>;
  prepareChat?: (target: Target, attempt: NewChatSubmissionAttempt) => Promise<void>;
  sendPrompt: (target: Target, submissionId: string) => Promise<boolean>;
  /** The optimistic send has started and the allocated Chat can be shown. */
  onSubmissionStarted?: (target: Target, attempt: NewChatSubmissionAttempt) => void;
  rejectionError?: (target: Target) => Error;
};

type SubmissionIdFactory = () => string;

function createSubmissionId(): string {
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  return `sub_${Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')}`;
}

function targetScopeIdentity(scope: NewChatSubmissionTargetScope): string {
  return JSON.stringify([scope.workspaceId, scope.runtimeUrl]);
}

/**
 * Only fields that affect the prompt request belong in this identity. The
 * Scratchpad manifest remains authoritative, so structured references are
 * represented by their ordered type/id pairs instead of renderer metadata.
 */
export function newChatSubmissionPayloadIdentity(payload: NewChatSubmissionPayload): string {
  return JSON.stringify({
    prompt: payload.prompt,
    composerPreferences: {
      mode: payload.composerPreferences.mode ?? null,
      llmId: payload.composerPreferences.llm_id ?? null,
      extraToolServerIds: payload.composerPreferences.extra_tool_server_ids ?? [],
      disabledMcpServerIds: payload.composerPreferences.disabled_mcp_server_ids ?? [],
    },
    scratchDraftId: payload.scratchpad?.scratchDraftId ?? null,
    scratchRefs: payload.scratchpad?.scratchRefs.map(({ scratchType, refId }) => [
      scratchType,
      refId,
    ]) ?? [],
  });
}

/**
 * Owns a single not-yet-navigated Chat. Admission is acquired synchronously
 * in `start`, before `createChat` can run, so two renderer submit events cannot
 * allocate two Chats. A failed prompt attempt keeps both the Chat and the
 * payload's explicit idempotency key for a safe retry.
 */
export class NewChatSubmissionSession<Target> {
  private inFlight = false;
  private retainedChat: Target | null = null;
  private retainedRequestedScopeIdentity: string | null = null;
  private retainedTargetScopeIdentity: string | null = null;
  private previousPayloadIdentity: string | null = null;
  private previousSubmissionId: string | null = null;
  private previousSubmissionTarget: Target | null = null;

  constructor(private readonly submissionIdFactory: SubmissionIdFactory = createSubmissionId) {}

  start(
    payload: NewChatSubmissionPayload,
    operations: NewChatSubmissionOperations<Target>,
  ): Promise<Target> | null {
    if (this.inFlight) return null;
    this.inFlight = true;

    const payloadIdentity = newChatSubmissionPayloadIdentity(payload);
    const requestedScopeIdentity = targetScopeIdentity(operations.targetScope);
    const matchesRequestedScope = requestedScopeIdentity === this.retainedRequestedScopeIdentity;
    const matchesAuthoritativeScope = requestedScopeIdentity === this.retainedTargetScopeIdentity;

    // The initial renderer estimate may differ from the allocated target (for
    // example while a default workspace or reconnected remote runtime is being
    // published into host state). Accept either identity for this retained
    // target. Once the authoritative identity is observed, discard the stale
    // estimate so a later real switch back cannot reuse the wrong Chat.
    if (this.retainedChat !== null && matchesAuthoritativeScope) {
      this.retainedRequestedScopeIdentity = requestedScopeIdentity;
    } else if (this.retainedChat !== null && !matchesRequestedScope) {
      this.retainedChat = null;
      this.retainedRequestedScopeIdentity = null;
      this.retainedTargetScopeIdentity = null;
    }

    const submissionId = this.retainedChat !== null
      && this.previousSubmissionTarget === this.retainedChat
      && payloadIdentity === this.previousPayloadIdentity
      ? this.previousSubmissionId ?? this.submissionIdFactory()
      : this.submissionIdFactory();
    this.previousPayloadIdentity = payloadIdentity;
    this.previousSubmissionId = submissionId;
    this.previousSubmissionTarget = this.retainedChat;

    const submission = this.run(
      operations,
      submissionId,
      requestedScopeIdentity,
    );
    return submission.finally(() => {
      this.inFlight = false;
    });
  }

  private async run(
    operations: NewChatSubmissionOperations<Target>,
    submissionId: string,
    requestedScopeIdentity: string,
  ): Promise<Target> {
    const assertCurrent = () => {
      if (operations.isCurrent?.() === false) throw new Error('Chat setup was superseded by a Space or connection change.');
    };
    assertCurrent();
    let target = this.retainedChat;
    let created = false;
    if (target === null) {
      target = await operations.createChat();
      // Retain immediately after allocation. Any later fetch, hydration, or
      // prompt acknowledgement failure must retry against this same Chat.
      this.retainedChat = target;
      this.retainedRequestedScopeIdentity = requestedScopeIdentity;
      this.retainedTargetScopeIdentity = targetScopeIdentity(operations.targetScopeOf(target));
      this.previousSubmissionTarget = target;
      created = true;
    }

    assertCurrent();
    await operations.prepareChat?.(target, { submissionId, created });
    assertCurrent();
    const attempt = { submissionId, created };
    const acceptance = operations.sendPrompt(target, submissionId);
    if (operations.isCurrent?.() !== false) operations.onSubmissionStarted?.(target, attempt);
    const accepted = await acceptance;
    if (!accepted) {
      throw operations.rejectionError?.(target)
        ?? new Error('Prompt was not durably accepted.');
    }
    return target;
  }
}
