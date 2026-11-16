import React, { memo, useCallback, useRef, useEffect, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { useActiveSpace } from '@/providers/space-provider';
import type { IconType } from 'react-icons';
import {
  Maximize2,
  MessageSquareText,
  Minimize2,
  ScanLine,
  VenetianMask,
  ArrowUpIcon,
  AtSignIcon,
  CircleAlertIcon,
  FolderIcon,
  LoaderIcon,
  MapIcon,
  PaperclipIcon,
  PlayIcon,
  PlusIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  ShieldOffIcon,
  ShieldQuestionIcon,
  SlidersHorizontalIcon,
  SquareIcon,
  XIcon,
} from 'lucide-react';
import {
  BUILT_IN_COMMANDS,
  createCompactCommand,
  createScheduleCommand,
  type SlashCommand,
} from '../composer/commands';
import { parseGoalCommand, type NewChatGoal } from '../composer/goal-command';
import {
  newChatGoalFrom,
  runGoalCommand,
  type GoalMessages,
} from '../composer/run-goal-command';
import { CreateScheduledTaskModal } from '@/features/scheduled-tasks/components/CreateScheduledTaskModal';
import type { ScheduledTask } from '@/features/scheduled-tasks/types';
import { toast } from 'sonner';
import {
  ScratchpadController,
  scratchRefFromDraftItem,
  type ScratchpadConversationCandidate,
  type ScratchDraftItem,
  type ScratchpadProviderAvailability,
  type ScratchpadSelection,
} from 'zod-runtime-bindings/scratchpad';
import { ChatContextIndicator } from './chat-context-indicator';
import { QueuedPrompts } from './queued-prompts';
import type { FollowUp, SteeringPrompt, SteerQueuedPromptResult } from 'zod-runtime-bindings/types';
import { ModelPicker } from './model-picker';
import { HarnessPicker } from './harness-picker';
import { HarnessOptionPickers } from './harness-option-pickers';
import { ComposerOptionSelect } from './composer-option-select';
import { useExecutionHarnesses } from '../hooks/use-execution-harnesses';
import { useHarnessCommands, useHarnessOptions } from '../hooks/use-harness-options';
import { defaultThinkingLevel, resolveEffectiveThinkingLevel, THINKING_LEVEL_DESCRIPTION_KEYS, THINKING_LEVEL_LABEL_KEYS } from './thinking-level';
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
} from '@/ui/attachment';
import { Button } from '@/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/ui/dropdown-menu';
import { Separator } from '@/ui/separator';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ui/tooltip';
import { cn } from '@/lib/utils';
import { getElectronAPI } from '@/lib/rpc';
import type {
  ComposerPreferences,
  QueuedPrompt,
  StoreLlm,
} from 'zod-runtime-bindings';
import {
  useConnectivityStatus,
  useGatewayReachable,
  useRuntimeUrlForWorkspace,
  useExperimentalFeature,
} from '@/providers/host-state-provider';
import { queryKeys } from '@/lib/query-keys';
import type { ComposerChat } from '../hooks/use-composer-chat';
import { useInstalledSkills } from '../hooks/use-installed-skills';
import { useInstalledPrompts } from '../hooks/use-installed-prompts';
import { useComposerBots } from '../hooks/use-composer-bots';
import { isLlmIdInRegistry, resolveValidLlmId } from '../hooks/use-llm-registry';
import { ComposerEditor, type ComposerEditorHandle } from '../composer/ComposerEditor';
import type { SubmitOptions } from '@/ui/lexical/plugins/SubmitOnEnterPlugin';
import { shouldRestComposer } from './composer-resting';
import { useComposerRestTransition } from './use-composer-rest-transition';
import { useComposerWake } from './chat-shell/use-composer-scroll-rest';
import { RunContextStrip } from './chat-shell/run-context-strip';
import { deliverInitialChatSubmission, type InitialChatSubmission } from '../composer/initial-chat-submission';
import type { ComposerScratchReference } from '../composer/nodes/ComposerScratchRefNode';
import {
  openDraftAttachmentInPane,
  openFileInFilesPane,
  openUrlInBrowserPane,
  promoteDraftAttachmentPanelsInPane,
  registerComposerAnnotationHandler,
  registerComposerFillHandler,
  registerComposerImageHandler,
  type ComposerAnnotationRequest,
} from '@/chat-dock/dock-actions';
import {
  publishAnnotationReferencePresence,
  publishAnnotationReferenceReplacement,
} from '../annotations/annotation-lifecycle';
import { useAnnotationReferencePresence } from '../annotations/use-annotation-reference-presence';
import { registerChatUiDraftLifecycle, useChatUiStore } from '@/chat-dock/chat-ui-store';
import { notificationCopy } from '@/features/notifications/notification-copy';
import { connectivityState } from '@/features/connectivity/connectivity-state';
import { ToolsSkillsDialog } from './tools-skills-dialog';
import { ConversationScratchpadDialog } from './conversation-scratchpad-dialog';
import { AppShotDialog } from './app-shot-dialog';
import { ChatBottomSheet } from './chat-shell/bottom-sheet';
import {
  createClipboardImageDisplayName,
  createLongPastePreview,
  createPasteDisplayName,
  scratchPasteFrom,
  reconcileScratchReferencesForSubmit,
  scratchReferenceMatchesDraftItem,
  scratchSubmission,
  type ScratchComposerReference,
  type ScratchComposerSubmission,
} from '../scratchpad/composer-scratchpad';
import {
  ScratchReferenceTransitionQueue,
  type ScratchReferencePresenceTransition,
} from '../scratchpad/reference-presence';
import {
  CHAT_DRAG_MIME_TYPE,
  composerDropKind as resolveComposerDropKind,
  partitionDroppedLocalItems,
  readChatDragPayload,
  type ComposerDropKind,
} from '../scratchpad/drag-and-drop';
import { readWorkspaceFileDrag, WORKSPACE_FILE_DRAG_TYPE } from '@/features/files/lib/file-drag';
import {
  listRendererScratchpadProviders,
  openRendererScratchpadProvider,
  resolveScratchpadProviders,
  type RendererScratchpadProviderAdapter,
} from '../scratchpad/provider-registry';
import { ScratchTypeIcon } from '../scratchpad/scratchpad-icons';
import { ScratchpadAttachment } from '../scratchpad/scratchpad-attachment';
import { toWorkspaceRelative } from './message-bubble/link-routing';
import {
  useImageObjectUrl,
  useScratchpadImagePreview,
} from '../scratchpad/use-scratchpad-image-preview';

type ComposerMode = NonNullable<ComposerPreferences['mode']>;

/**
 * The permission posture picker.
 *
 * These options answer one question — who approves an action the agent wants
 * to take? You do (Ask Permission), nobody does (Bypass Permission), or a
 * review model does (Auto). Auto sits between the other two because that is
 * where it sits in risk, and it belongs on this axis rather than beside
 * Incognito: a checkbox would have made "Ask Permission + Auto" a state
 * someone has to interpret, when it is really just one choice.
 *
 * `AUTO_MODE_VALUE` is a value for this dropdown only. On the wire auto mode is
 * `mode: 'edit'` plus `auto_mode: true`, which is the contract the runtime
 * already validates — the picker is a view over that pair, not a fourth
 * harness mode.
 */
const AUTO_MODE_VALUE = 'auto';

const MODES = [
  {
    value: 'edit',
    icon: ShieldQuestionIcon,
    labelKey: 'composer_mode_ask_permission',
    descriptionKey: 'composer_mode_ask_permission_description',
  },
  {
    value: AUTO_MODE_VALUE,
    // Shield-check, not sparkles: this picker answers "who approves?", and a
    // review model approving is the same gesture as the app's other approved
    // states (approval sheet, login). Sparkles read as "AI does something".
    icon: ShieldCheckIcon,
    labelKey: 'composer_mode_auto',
    descriptionKey: 'auto_mode_description',
  },
  {
    value: 'plan',
    icon: MapIcon,
    labelKey: 'composer_mode_plan',
    descriptionKey: 'composer_mode_plan_description',
  },
  {
    value: 'dangerous-edit',
    icon: ShieldOffIcon,
    labelKey: 'composer_mode_bypass_permission',
    descriptionKey: 'composer_mode_bypass_permission_description',
  },
] as const satisfies readonly {
  value: ComposerMode;
  icon: IconType;
  labelKey: string;
  descriptionKey: string;
}[];

type PendingScratchUpload = {
  id: string;
  content: Blob;
  displayName: string;
  mediaType: string;
  scratchType: 'file' | 'paste';
  insertionReserved: boolean;
  leadingText?: string;
  status: 'uploading' | 'failed' | 'cancelled';
  progress: number | null;
  error?: string;
};

class ScratchReferenceManifestMismatchError extends Error {
  constructor() {
    super('This Scratchpad chip no longer matches its draft manifest.');
    this.name = 'ScratchReferenceManifestMismatchError';
  }
}

class ScratchReferenceClaimedByAnotherChatError extends Error {
  constructor() {
    super('This Scratchpad item belongs to another Chat.');
    this.name = 'ScratchReferenceClaimedByAnotherChatError';
  }
}

function ScratchpadAttachmentChip({
  reference,
  controller,
  onRemove,
  onOpen,
  removeLabel,
  disabled = false,
}: {
  reference: ComposerScratchReference;
  controller: ScratchpadController | null;
  onRemove: (reference: ComposerScratchReference) => void;
  onOpen?: () => void;
  removeLabel: string;
  disabled?: boolean;
}) {
  const loadImage = useCallback(
    (signal: AbortSignal) => controller!.loadDraftImage(
      reference.draftId,
      reference.ref.refId,
      signal,
    ),
    [controller, reference.draftId, reference.ref.refId],
  );
  const thumbnailSrc = useScratchpadImagePreview(
    reference.ref,
    controller ? loadImage : null,
  );

  return (
    <ScratchpadAttachment
      reference={reference.ref}
      size="xs"
      className="max-w-52"
      thumbnailSrc={thumbnailSrc}
      onOpen={onOpen}
      showAnnotationPreview
      actions={(
        <AttachmentActions>
          <AttachmentAction
            type="button"
            aria-label={removeLabel}
            disabled={disabled}
            onClick={() => onRemove(reference)}
          >
            <XIcon size="1em" aria-hidden />
          </AttachmentAction>
        </AttachmentActions>
      )}
    />
  );
}

function PendingScratchUploadMedia({ upload }: { upload: PendingScratchUpload }) {
  const thumbnailSrc = useImageObjectUrl(upload.content, upload.mediaType);
  const [failedThumbnailSrc, setFailedThumbnailSrc] = React.useState<string | null>(null);
  const visibleThumbnailSrc = thumbnailSrc && thumbnailSrc !== failedThumbnailSrc
    ? thumbnailSrc
    : null;

  return (
    <AttachmentMedia variant={visibleThumbnailSrc ? 'thumbnail' : 'icon'}>
      {visibleThumbnailSrc ? (
        <img
          src={visibleThumbnailSrc}
          alt=""
          decoding="async"
          onError={() => setFailedThumbnailSrc(visibleThumbnailSrc)}
        />
      ) : (
        <ScratchTypeIcon scratchType={upload.scratchType} aria-hidden />
      )}
    </AttachmentMedia>
  );
}

function isPermanentScratchReferenceError(cause: unknown): boolean {
  if (
    cause instanceof ScratchReferenceManifestMismatchError
    || cause instanceof ScratchReferenceClaimedByAnotherChatError
  ) return true;
  if (!cause || typeof cause !== 'object' || !('code' in cause)) return false;
  return new Set([
    'scratchpad_draft_not_found',
    'scratchpad_reference_not_found',
    'scratchpad_forbidden',
  ]).has((cause as { code?: unknown }).code as string);
}

function ComposerExpansionSurface({
  open,
  onOpenChange,
  ariaLabel,
  collapseLabel,
  toolbarContainerRef,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  ariaLabel: string;
  collapseLabel: string;
  toolbarContainerRef: React.RefCallback<HTMLDivElement>;
  children: React.ReactNode;
}) {
  if (!open) return <>{children}</>;

  return (
    <ChatBottomSheet
      open
      ariaLabel={ariaLabel}
      onEscape={() => onOpenChange(false)}
      className="flex h-[78vh] max-h-208 flex-col overflow-hidden rounded-xl"
    >
      <div
        className="flex min-h-8 shrink-0 items-center gap-2 px-6 py-3"
        data-expanded-composer-sheet
      >
        <div ref={toolbarContainerRef} className="flex min-w-0 flex-1 items-center" />
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={() => onOpenChange(false)}
          title={collapseLabel}
          aria-label={collapseLabel}
        >
          <Minimize2 data-icon="inline-start" aria-hidden />
        </Button>
      </div>
      <Separator />
      <div className="flex min-h-0 flex-1 flex-col px-4 pb-4 pt-3">
        {children}
      </div>
    </ChatBottomSheet>
  );
}

/** A prompt handed to the composer from outside; a new `nonce` asks again. */
export type ComposerFillRequest = { text: string; nonce: number };

type ChatInputComposerProps = {
  onCompact?: () => Promise<boolean>;
  isCompacting?: boolean;
  onSubmit: (prompt: string, composerPreferences: ComposerPreferences,
    scratchpad?: ScratchComposerSubmission,
    /** The runtime accepted the prompt; it may not be saved yet. */
    onAdmitted?: () => void,
    /** `/goal <condition>` typed in a new chat: the goal, with any limits,
     * to set on the chat this submission creates before its first turn. */
    goal?: NewChatGoal,
    /** Sent while a turn runs: steered into it (Enter), or queued (Cmd/Ctrl+Enter). */
    followUp?: FollowUp,
  ) => Promise<boolean>;
  onStop: () => void;
  /**
   * Resumes the chat's last turn, which ended early. While the composer is
   * empty, its button plays the turn on (▶) instead of sending.
   */
  onResume?: () => void;
  queuedPrompts?: readonly QueuedPrompt[];
  /** The user's Stop paused the queue until Resume. */
  queueHeld?: boolean;
  steeringPrompts?: readonly SteeringPrompt[];
  onSteerQueuedPrompt?: (queueId: string) => Promise<SteerQueuedPromptResult>;
  onRemoveQueuedPrompt?: (queueId: string) => void;
  onResumePromptQueue?: () => void;
  isBusy: boolean;
  /** Keep drafts editable while the parent verifies a required submission target. */
  submissionBlocked?: boolean;
  chat: ComposerChat;
  llms: StoreLlm[];
  onRefreshLlms: () => void;
  isRefreshingLlms: boolean;
  canUseLlms?: boolean;
  canRefreshLlms?: boolean;
  runtimeStatus?: 'starting' | 'ready' | 'error';
  onPreferencesChange?: (next: ComposerPreferences) => void;
  topAccessory?: React.ReactNode;
  /** Input controls below pending messages and directly above the editor. */
  inputAccessory?: React.ReactNode;
  /** The git island, shown in the strip tucked under the card. */
  runContext?: React.ReactNode;
  /**
   * T3 Code's resting composer (composer-resting.ts): one row, without the
   * mode and model row. Chats outside a git repository always use it.
   */
  resting?: boolean;
  /** Rested for now by a scroll back through the chat (use-composer-scroll-rest.ts). */
  restOnScroll?: boolean;
  /** Called when the reader turns to a composer rested by a scroll. */
  onWake?: () => void;
  /** Optional context-specific hint shown in place of the generic prompt. */
  inputPlaceholder?: string;
  /** The user's likely next prompt after the last reply; the empty editor offers it while idle. */
  suggestion?: string | null;
  /** Tighter new-chat presentation; expanded and active-chat composers retain normal density. */
  compact?: boolean;
  /** Gives the new-chat editor a larger writing surface inside the compact shell. */
  prominentInput?: boolean;
  /** Whether the composer exposes its expanded editing surface. */
  showExpandButton?: boolean;
  /** Replaces the draft with this text, once per request, as when a suggestion is picked. */
  fillRequest?: ComposerFillRequest | null;
  /**
   * Past user-message contents in chronological order (oldest → newest).
   * Drives the terminal-style ↑/↓ history navigation: pressing ArrowUp on
   * an empty composer (or one already navigating) loads the most recent
   * prompt; subsequent ArrowUp presses walk further back; ArrowDown walks
   * forward and ultimately restores the in-progress draft.
   */
  historyMessages?: string[];
  /**
   * Pane this composer belongs to. Used to register its image `addFiles` so
   * other panels in the same pane (e.g. the pptx viewer) can attach an image
   * directly into this composer's pending attachments.
   */
  paneId?: string;
  /**
   * New Chat sets Incognito with a toggle; a chat in progress only marks it;
   * `none` shows neither, for a new chat that can't be incognito.
   */
  incognitoControlVariant?: 'toggle' | 'icon' | 'none';
  /** Workspace-scoped runtime URL; falls back to host state for legacy callers. */
  runtimeUrlOverride?: string | null;
  /** Retained allocated Chat used by new-chat lost-ack retries. */
  scratchpadClaimChatId?: string | null;
  /** Native client and runtime share one filesystem namespace. */
  localPathAttachmentsEnabled?: boolean;
  /** Files staged once when a newly-created surface first mounts the composer. */
  initialFiles?: readonly File[];
  /** Changes when the same mounted composer should stage another initial file batch. */
  initialFilesKey?: string | null;
  onInitialFilesAttached?: () => void;
  initialSubmission?: InitialChatSubmission;
};

export const ChatInputComposer = memo(function ChatInputComposer({
  onSubmit,
  onStop,
  onResume,
  onCompact,
  isCompacting = false,
  queuedPrompts = [],
  queueHeld = false,
  steeringPrompts = [],
  onSteerQueuedPrompt,
  onRemoveQueuedPrompt,
  onResumePromptQueue,
  isBusy,
  submissionBlocked = false,
  chat,
  llms,
  onRefreshLlms,
  isRefreshingLlms,
  canUseLlms = true,
  canRefreshLlms = true,
  runtimeStatus = 'ready',
  onPreferencesChange,
  topAccessory = null,
  inputAccessory = null,
  runContext = null,
  resting = false,
  restOnScroll = false,
  onWake,
  inputPlaceholder,
  suggestion = null,
  compact = false,
  prominentInput = false,
  showExpandButton = true,
  fillRequest = null,
  historyMessages,
  paneId,
  incognitoControlVariant = 'icon',
  runtimeUrlOverride,
  scratchpadClaimChatId: scratchpadClaimChatIdOverride,
  localPathAttachmentsEnabled = true,
  initialFiles = [],
  initialFilesKey = null,
  onInitialFilesAttached,
  initialSubmission,
}: ChatInputComposerProps) {
  const { t } = useTranslation('chat');
  const workspaceId = chat.workspace_id ?? null;
  const managementOnly = chat.metadata?.zod_internal_purpose === 'manager';
  const scratchpadClaimChatId = scratchpadClaimChatIdOverride
    ?? (chat.chat_id === '__new__' ? null : chat.chat_id);
  // Set by `/schedule`, which opens the New task form seeded from this chat.
  const [scheduleSeed, setScheduleSeed] = React.useState<Partial<ScheduledTask> | null>(null);
  const composerDraftKey = JSON.stringify([workspaceId, chat.chat_id]);
  const composerDraft = useChatUiStore(
    (state) => state.composerDrafts[composerDraftKey] ?? initialSubmission?.text ?? '',
  );
  const setComposerDraft = useChatUiStore((state) => state.setComposerDraft);
  // Every draft write this composer makes goes through here, and the last one
  // is remembered with its chat. Saves trail the editor by a pause, so one can
  // still be in the store while the editor reads empty (just cleared, or only
  // whitespace); the transferred-draft restore below must not take that echo
  // for a hand-over. A ref, not state: it changes with the store write itself,
  // so no render sees one without the other.
  const ownDraft = useRef<{ key: string; draft: string } | null>(null);
  const persistComposerDraft = useCallback((draft: string) => {
    ownDraft.current = { key: composerDraftKey, draft };
    setComposerDraft(workspaceId, chat.chat_id, draft);
  }, [chat.chat_id, composerDraftKey, setComposerDraft, workspaceId]);
  // The parent only needs content presence for send-button state. Lexical
  // publishes this on empty/non-empty transitions, avoiding parent renders
  // for ordinary keystrokes. The exact draft reaches Zustand after a pause.
  const [composerHasContent, setComposerHasContent] = React.useState(
    composerDraft.trim().length > 0,
  );
  const [composerSurface, setComposerSurface] = React.useState(() => ({
    draftKey: composerDraftKey,
    expanded: false,
    initialDraft: composerDraft,
    restoreVersion: 0,
  }));
  const [composerToolbarContainer, setComposerToolbarContainer] = React.useState<HTMLDivElement | null>(null);
  const [presenceDraftKey, setPresenceDraftKey] = React.useState(composerDraftKey);
  if (presenceDraftKey !== composerDraftKey) {
    // Retargeted to another chat: the editor remounts with that chat's
    // draft and publishes the precise value after restoring it.
    setPresenceDraftKey(composerDraftKey);
    setComposerHasContent(composerDraft.trim().length > 0);
  }
  if (composerSurface.draftKey !== composerDraftKey) {
    // Expansion is chat-local UI. A chat switch returns to the inline
    // surface and restores that chat's own persisted draft.
    setComposerSurface({
      draftKey: composerDraftKey,
      expanded: false,
      initialDraft: composerDraft,
      restoreVersion: 0,
    });
  }
  const draftIsOwnEcho = ownDraft.current?.key === composerDraftKey
    && ownDraft.current.draft === composerDraft;
  if (
    composerSurface.draftKey === composerDraftKey
    && !composerHasContent
    && !composerSurface.initialDraft
    && composerDraft
    && !draftIsOwnEcho
  ) {
    // A submission started on another surface can fail after this Chat's
    // composer mounted. Restore that transferred draft only while the live
    // editor is still empty, so user typing is never overwritten, and never
    // what this composer saved itself.
    setComposerSurface({
      ...composerSurface,
      initialDraft: composerDraft,
      restoreVersion: composerSurface.restoreVersion + 1,
    });
  }
  const composerExpanded = composerSurface.draftKey === composerDraftKey
    ? composerSurface.expanded
    : false;
  const composerEditorInitialDraft = composerSurface.draftKey === composerDraftKey
    ? composerSurface.initialDraft
    : composerDraft;
  const registerComposerDraftLifecycle = useCallback(
    (flush: () => void, discard: () => void) =>
      registerChatUiDraftLifecycle(workspaceId, chat.chat_id, flush, discard),
    [chat.chat_id, workspaceId],
  );
  const [toolsOpen, setToolsOpen] = React.useState(false);
  const [conversationOpen, setConversationOpen] = React.useState(false);
  const [appShotOpen, setAppShotOpen] = React.useState(false);
  const [scratchUploads, setScratchUploads] = React.useState<PendingScratchUpload[]>([]);
  const [scratchReferences, setScratchReferences] = React.useState<ComposerScratchReference[]>([]);
  useAnnotationReferencePresence(scratchReferences);
  const [activeDropKind, setActiveDropKind] = React.useState<
    ComposerDropKind | null
  >(null);
  const [isSubmitting, setIsSubmitting] = React.useState(false);
  // The resting composer (resting): one row, the mode and model row
  // tucked away, whether or not it is in use.
  const composerResting = shouldRestComposer({
    resting: resting || restOnScroll,
    expanded: composerExpanded,
    dropping: activeDropKind !== null,
  });
  const composerFrameRef = useRef<HTMLFormElement>(null);
  useComposerRestTransition(composerFrameRef, composerResting);
  const wakeHandlers = useComposerWake(restOnScroll ? onWake : undefined);
  const [scratchProviderAvailability, setScratchProviderAvailability] = React.useState<
    Record<string, ScratchpadProviderAvailability>
  >({});
  const [effectivePreferences, setEffectivePreferences] = React.useState(chat.composer_preferences);
  const [showModelSelectionWarning, setShowModelSelectionWarning] = React.useState(false);
  const effectivePreferencesRef = useRef(chat.composer_preferences);
  const submitInFlightRef = useRef(false);
  // How the submit under way follows a running turn (Enter steers, Cmd/Ctrl+Enter queues).
  const followUpRef = useRef<FollowUp>('steer');
  const editorRef = useRef<ComposerEditorHandle>(null);
  const initialSubmissionStarted = useRef<string | null>(null);
  const initialSubmissionSeed = useRef<{ id: string; text: string } | null>(null);
  const currentComposerDraftKey = useRef(composerDraftKey);
  currentComposerDraftKey.current = composerDraftKey;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const scratchUploadAbortRef = useRef(new Map<string, AbortController>());
  const scratchpadDragDepthRef = useRef(0);

  // Trigger sources for the inline picker.
  const workspaceRuntimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const runtimeUrl = runtimeUrlOverride ?? workspaceRuntimeUrl;
  const selectedHarnessId = effectivePreferences.harness_id ?? 'zod';
  const nativeHarness = selectedHarnessId === 'zod';
  // External agents are experimental: off, the picker shows only on a chat
  // already using one, so it can be switched back to Zod. Space Coordinator
  // always runs on Zod: its tools are the runtime's own.
  const acpAgentsEnabled = useExperimentalFeature('acp_harnesses');
  const showHarnessPicker = !managementOnly && (acpAgentsEnabled || !nativeHarness);
  const harnessCatalog = useExecutionHarnesses(runtimeUrl, workspaceId ?? undefined);
  const isHarnessCurrent = harnessCatalog.isCurrent;
  const selectedHarness = harnessCatalog.harnesses.find(harness => harness.id === selectedHarnessId);
  const externalHarnessReady = harnessCatalog.canUse && selectedHarness?.available === true;
  const harnessCommands = useHarnessCommands(
    externalHarnessReady ? runtimeUrl : null, selectedHarnessId, workspaceId ?? null, chat.chat_id,
  );
  const harnessOptions = useHarnessOptions(
    externalHarnessReady ? runtimeUrl : null, selectedHarnessId, workspaceId ?? null, chat.chat_id,
    effectivePreferences.harness_options,
  );
  const { bots: mentionBots, refresh: refreshBots } = useComposerBots(runtimeUrl, workspaceId ?? undefined);
  const gatewayReachable = useGatewayReachable();
  const { spaces } = useActiveSpace();
  // A retained pane belongs to its own machine, not the currently selected
  // Space. Local connectivity probes say nothing about an SSH runtime.
  const localGatewayUnavailable = nativeHarness && workspaceId !== null && !gatewayReachable && spaces.some(space =>
    space.kind === 'local' && space.workspaceIds.includes(workspaceId) &&
    space.connected && space.runtimeUrl === runtimeUrl);
  const connectivity = useConnectivityStatus();
  const connectivityKey = connectivityState(connectivity, gatewayReachable, 'gateway');
  const scratchpadController = useMemo(
    () => runtimeUrl && workspaceId
      ? new ScratchpadController(runtimeUrl, workspaceId)
      : null,
    // Chat-scoped even when two routes share the same workspace/runtime: a
    // controller owns one unsent draft and must never bleed it across chats.
    [chat.chat_id, runtimeUrl, workspaceId],
  );
  const openScratchReference = useCallback((reference: ComposerScratchReference) => {
    if (!paneId) return;
    const target = reference.ref.target;
    if (target.kind === 'local_content') {
      openDraftAttachmentInPane(paneId, {
        draftId: reference.draftId,
        refId: reference.ref.refId,
        displayName: reference.ref.displayName,
        mediaType: target.mediaType,
        sizeBytes: target.sizeBytes,
      });
      return;
    }
    if (target.kind === 'local_path') {
      const relativePath = toWorkspaceRelative(target.canonicalPath, chat.workspace_root ?? null);
      if (relativePath) openFileInFilesPane(paneId, relativePath);
      return;
    }
    if (target.canonicalUrl) openUrlInBrowserPane(paneId, target.canonicalUrl);
  }, [chat.workspace_root, paneId]);
  const canOpenScratchReference = useCallback((reference: ComposerScratchReference): boolean => {
    if (!paneId) return false;
    const target = reference.ref.target;
    if (target.kind === 'local_content') return true;
    if (target.kind === 'local_path') {
      return Boolean(toWorkspaceRelative(target.canonicalPath, chat.workspace_root ?? null));
    }
    return Boolean(target.canonicalUrl);
  }, [chat.workspace_root, paneId]);
  const scratchReferenceTransitions = useMemo(
    () => new ScratchReferenceTransitionQueue(),
    [scratchpadController],
  );
  const scratchpadControllerRef = useRef(scratchpadController);
  scratchpadControllerRef.current = scratchpadController;
  const scratchProvidersQuery = useQuery({
    queryKey: queryKeys.scratchpadProviders(runtimeUrl, workspaceId),
    queryFn: () => scratchpadController!.listProviders(),
    enabled: scratchpadController !== null,
    staleTime: 10_000,
  });
  const scratchProviders = resolveScratchpadProviders(scratchProvidersQuery.data);
  const scratchProviderLoadError = scratchProvidersQuery.isError
    ? scratchProvidersQuery.error instanceof Error && scratchProvidersQuery.error.message.trim()
      ? scratchProvidersQuery.error.message
      : t('scratchpad_providers_load_failed')
    : null;
  const registeredScratchpadProviders = useMemo(() => listRendererScratchpadProviders(), []);
  const scratchpadProviderContext = useMemo(() => ({
    serverAvailability: scratchProviders,
    disabledProviderIds: localPathAttachmentsEnabled ? [] : ['local_folder'],
    openLocalFilePicker: () => {
      if (!submitInFlightRef.current) fileInputRef.current?.click();
    },
    openLocalFolderPicker: async () => {
      if (submitInFlightRef.current || !workspaceId) return null;
      return getElectronAPI().selectScratchpadFolder(workspaceId);
    },
    openConversationPicker: () => {
      if (!submitInFlightRef.current) setConversationOpen(true);
    },
  }), [localPathAttachmentsEnabled, scratchProviders, workspaceId]);
  const isUploading = scratchUploads.some((upload) => upload.status === 'uploading');

  useEffect(() => {
    if (scratchProvidersQuery.data === undefined) return;
    let cancelled = false;
    void Promise.all(registeredScratchpadProviders.map(async (adapter) => {
      try {
        return [adapter.descriptor.id, await adapter.availability(scratchpadProviderContext)] as const;
      } catch (cause) {
        return [adapter.descriptor.id, {
          providerId: adapter.descriptor.id,
          label: adapter.descriptor.label,
          available: false,
          supportedTypes: adapter.descriptor.supportedTypes,
          reason: cause instanceof Error ? cause.message : 'Provider unavailable',
        }] as const;
      }
    })).then((entries) => {
      if (!cancelled) setScratchProviderAvailability(Object.fromEntries(entries));
    });
    return () => {
      cancelled = true;
    };
  }, [registeredScratchpadProviders, scratchpadProviderContext, scratchProvidersQuery.data]);

  useEffect(() => {
    setScratchUploads([]);
    // Child effects restore Lexical references before this controller reset.
    // Keep the tray in sync with that document instead of hiding its chips.
    setScratchReferences(editorRef.current?.getScratchRefs() ?? []);
    setActiveDropKind(null);
    scratchpadDragDepthRef.current = 0;
    return () => {
      for (const controller of scratchUploadAbortRef.current.values()) controller.abort();
      scratchUploadAbortRef.current.clear();
    };
  }, [scratchpadController]);

  const preferredScratchDraftId = useCallback(
    () => editorRef.current?.getScratchRefs()[0]?.draftId ?? null,
    [],
  );

  const runScratchUpload = useCallback((upload: PendingScratchUpload) => {
    if (!scratchpadController) {
      setScratchUploads((current) => current.map((candidate) => candidate.id === upload.id
        ? { ...candidate, status: 'failed', error: t('scratchpad_runtime_unavailable') }
        : candidate));
      return;
    }
    const abortController = new AbortController();
    scratchUploadAbortRef.current.set(upload.id, abortController);
    setScratchUploads((current) => current.map((candidate) => candidate.id === upload.id
      ? { ...candidate, status: 'uploading', progress: 0, error: undefined }
      : candidate));
    void scratchpadController.stageLocal({
      uploadId: upload.id,
      scratchType: upload.scratchType,
      displayName: upload.displayName,
      mediaType: upload.mediaType,
      content: upload.content,
      draftId: preferredScratchDraftId(),
      signal: abortController.signal,
      onProgress: ({ percent }) => {
        setScratchUploads((current) => current.map((candidate) => candidate.id === upload.id
          ? { ...candidate, progress: percent }
          : candidate));
      },
    }).then(async (item) => {
      const draftId = scratchpadController.draftId;
      if (!draftId) throw new Error(t('scratchpad_missing_draft'));
      if (
        scratchpadControllerRef.current !== scratchpadController
        || submitInFlightRef.current
      ) {
        await scratchpadController.abandon(draftId, item.refId).catch(() => undefined);
        editorRef.current?.discardScratchInsertion(upload.id);
        setScratchUploads((current) => current.filter((candidate) => candidate.id !== upload.id));
        return;
      }
      const reference = { draftId, ref: scratchRefFromDraftItem(item) };
      const editor = editorRef.current;
      let inserted = false;
      if (editor && upload.insertionReserved) {
        inserted = editor.resolveScratchInsertion(upload.id, reference, upload.leadingText);
      } else if (editor) {
        // Defensive fallback for a programmatic upload queued before the
        // Lexical bridge mounted. User picker/paste flows always reserve.
        editor.insertScratchRef(reference, upload.leadingText);
        inserted = true;
      }
      if (!inserted) {
        await scratchpadController.abandon(draftId, item.refId).catch(() => undefined);
      }
      setScratchUploads((current) => current.filter((candidate) => candidate.id !== upload.id));
    }).catch((cause: unknown) => {
      const cancelled = cause instanceof DOMException && cause.name === 'AbortError';
      setScratchUploads((current) => current.map((candidate) => candidate.id === upload.id
        ? {
            ...candidate,
            status: cancelled ? 'cancelled' : 'failed',
            error: cancelled
              ? t('scratchpad_upload_cancelled')
              : cause instanceof Error ? cause.message : t('scratchpad_upload_failed'),
          }
        : candidate));
    }).finally(() => {
      scratchUploadAbortRef.current.delete(upload.id);
    });
  }, [preferredScratchDraftId, scratchpadController, t]);

  const queueScratchUpload = useCallback((
    content: Blob,
    displayName: string,
    scratchType: 'file' | 'paste',
    leadingText?: string,
    mediaType?: string,
  ) => {
    if (submitInFlightRef.current) return false;
    const id = globalThis.crypto.randomUUID();
    const upload: PendingScratchUpload = {
      id,
      content,
      displayName,
      mediaType: mediaType || content.type || 'application/octet-stream',
      scratchType,
      insertionReserved: editorRef.current?.reserveScratchInsertion(id, displayName) ?? false,
      leadingText,
      status: 'uploading',
      progress: 0,
    };
    setScratchUploads((current) => [...current, upload]);
    runScratchUpload(upload);
    return true;
  }, [runScratchUpload]);

  const addFiles = useCallback((files: Iterable<File>) => {
    if (submitInFlightRef.current) return false;
    for (const file of files) {
      const displayName = file.name.trim() || `pasted-image-${globalThis.crypto.randomUUID()}`;
      queueScratchUpload(file, displayName, 'file');
    }
    return true;
  }, [queueScratchUpload]);

  const initialFilesAttachedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (isSubmitting || initialFiles.length === 0) return;
    const attachmentKey = initialFilesKey ?? 'initial';
    if (initialFilesAttachedKeyRef.current === attachmentKey) return;
    if (!addFiles(initialFiles)) return;
    initialFilesAttachedKeyRef.current = attachmentKey;
    onInitialFilesAttached?.();
  }, [addFiles, initialFiles, initialFilesKey, isSubmitting, onInitialFilesAttached]);

  const attachAppShot = useCallback((file: File) => (
    queueScratchUpload(file, file.name, 'file')
  ), [queueScratchUpload]);

  const handleAppShotOpenChange = useCallback((open: boolean) => {
    if (!submitInFlightRef.current || !open) setAppShotOpen(open);
  }, []);

  const cancelScratchUpload = useCallback((id: string) => {
    if (submitInFlightRef.current) return;
    scratchUploadAbortRef.current.get(id)?.abort();
  }, []);

  const retryScratchUpload = useCallback((upload: PendingScratchUpload) => {
    if (submitInFlightRef.current) return;
    runScratchUpload(upload);
  }, [runScratchUpload]);

  const dismissScratchUpload = useCallback((id: string) => {
    if (submitInFlightRef.current) return;
    editorRef.current?.discardScratchInsertion(id);
    setScratchUploads((current) => current.filter((item) => item.id !== id));
  }, []);

  const handleScratchpadSelection = useCallback(async (
    selection: ScratchpadSelection,
    signal?: AbortSignal,
  ) => {
    if (submitInFlightRef.current || signal?.aborted) {
      throw new DOMException(t('scratchpad_submit_in_progress'), 'AbortError');
    }
    if (selection.kind === 'local') {
      const queued = queueScratchUpload(
        selection.content,
        selection.displayName,
        selection.scratchType,
        undefined,
        selection.mediaType,
      );
      if (!queued) throw new DOMException(t('scratchpad_submit_in_progress'), 'AbortError');
      return;
    }
    if (!scratchpadController) throw new Error(t('scratchpad_runtime_unavailable'));
    let item: ScratchDraftItem;
    if (selection.kind === 'local_path') {
      item = await scratchpadController.stageLocalPath({
        scratchType: selection.scratchType,
        displayName: selection.displayName,
        path: selection.path,
        draftId: preferredScratchDraftId(),
      });
    } else if (selection.kind === 'conversation') {
      item = await scratchpadController.stageConversation({
        sourceChatId: selection.sourceChatId,
        draftId: preferredScratchDraftId(),
      });
    } else {
      item = await scratchpadController.stageAnnotation({
        comment: selection.comment,
        target: selection.target,
        quotedText: selection.quotedText,
        draftId: preferredScratchDraftId(),
      });
    }
    const draftId = scratchpadController.draftId;
    if (!draftId) throw new Error(t('scratchpad_missing_draft'));
    if (
      signal?.aborted
      || submitInFlightRef.current
      || scratchpadControllerRef.current !== scratchpadController
    ) {
      await scratchpadController.abandon(draftId, item.refId).catch(() => undefined);
      if (signal?.aborted) {
        throw new DOMException(t('scratchpad_selection_cancelled'), 'AbortError');
      }
      return;
    }
    const editor = editorRef.current;
    if (!editor) {
      await scratchpadController.abandon(draftId, item.refId).catch(() => undefined);
      return;
    }
    editor.insertScratchRef({ draftId, ref: scratchRefFromDraftItem(item) });
  }, [preferredScratchDraftId, queueScratchUpload, scratchpadController, t]);

  const openScratchpadProvider = useCallback((adapter: RendererScratchpadProviderAdapter) => {
    if (submitInFlightRef.current) return;
    void openRendererScratchpadProvider(
      adapter,
      scratchpadProviderContext,
      handleScratchpadSelection,
    ).catch((cause: unknown) => {
      toast.error(cause instanceof Error ? cause.message : t('scratchpad_runtime_unavailable'));
    });
  }, [handleScratchpadSelection, scratchpadProviderContext, t]);

  const restoreScratchReference = useCallback(async (
    reference: ScratchComposerReference,
  ) => {
    if (!scratchpadController) throw new Error(t('scratchpad_runtime_unavailable'));
    // A serialized Lexical draft lives in renderer storage, so the server
    // manifest must re-authorize its immutable metadata on every mount, undo,
    // and submit before the chip can be claimed.
    const manifest = await scratchpadController.hydrateDraft(reference.draftId);
    const authoritative = manifest.items[reference.ref.refId];
    if (!authoritative || !scratchReferenceMatchesDraftItem(reference.ref, authoritative)) {
      throw new ScratchReferenceManifestMismatchError();
    }
    if (authoritative.state === 'claimed') {
      if (
        scratchpadClaimChatId
        && authoritative.claimedChatId === scratchpadClaimChatId
      ) return;
      throw new ScratchReferenceClaimedByAnotherChatError();
    }
    let restored: ScratchDraftItem;
    try {
      restored = await scratchpadController.restore(
        reference.draftId,
        reference.ref.refId,
      );
    } catch (cause) {
      // A lost commit acknowledgement can race the hydrate above: the runtime
      // may finalize this exact Chat's claim just before /restore arrives.
      // Re-hydrate once and preserve the typed ref so the deterministic
      // submission id can reach the claim endpoint's idempotent path.
      if (
        scratchpadClaimChatId
        && cause
        && typeof cause === 'object'
        && 'code' in cause
        && (cause as { code?: unknown }).code === 'scratchpad_reference_claimed'
      ) {
        const latest = await scratchpadController.hydrateDraft(reference.draftId);
        const latestItem = latest.items[reference.ref.refId];
        if (
          latestItem
          && latestItem.state === 'claimed'
          && latestItem.claimedChatId === scratchpadClaimChatId
          && scratchReferenceMatchesDraftItem(reference.ref, latestItem)
        ) return;
      }
      throw cause;
    }
    if (!scratchReferenceMatchesDraftItem(reference.ref, restored)) {
      await scratchpadController.abandon(reference.draftId, reference.ref.refId);
      throw new ScratchReferenceManifestMismatchError();
    }
  }, [scratchpadClaimChatId, scratchpadController, t]);

  const handleScratchReferencePresenceChange = useCallback((
    transition: ScratchReferencePresenceTransition,
  ) => {
    if (!scratchpadController) return;
    void scratchReferenceTransitions.enqueue(transition, async ({ reference, present }) => {
      if (!present) {
        await scratchpadController.abandon(reference.draftId, reference.ref.refId);
        return;
      }
      await restoreScratchReference(reference);
    }).catch((cause: unknown) => {
      if (transition.present && isPermanentScratchReferenceError(cause)) {
        publishAnnotationReferencePresence(transition.reference, false);
        editorRef.current?.removeScratchRef(transition.reference, {
          suppressTransition: true,
        });
      }
      toast.error(cause instanceof Error ? cause.message : t('scratchpad_abandon_failed'));
    });
  }, [restoreScratchReference, scratchReferenceTransitions, scratchpadController, t]);

  useEffect(() => {
    if (!scratchpadController) return;
    // The controller can appear after the editor restored its persisted
    // Lexical state. Reconcile every still-present typed ref in that case.
    for (const reference of editorRef.current?.getScratchRefs() ?? []) {
      handleScratchReferencePresenceChange({ reference, present: true });
    }
  }, [handleScratchReferencePresenceChange, scratchpadController]);

  const selectConversation = useCallback(async (
    candidate: ScratchpadConversationCandidate,
    signal: AbortSignal,
  ) => {
    await handleScratchpadSelection({
      kind: 'conversation',
      scratchType: 'conversation',
      sourceChatId: candidate.chatId,
      displayName: candidate.title?.trim() || t('scratchpad_conversation_untitled'),
    }, signal);
  }, [handleScratchpadSelection, t]);

  const addAnnotation = useCallback(async (request: ComposerAnnotationRequest) => {
    if (submitInFlightRef.current) {
      throw new Error(t('scratchpad_submit_in_progress'));
    }
    if (!scratchpadController) throw new Error(t('scratchpad_runtime_unavailable'));
    const item = await scratchpadController.stageAnnotation({
      ...request,
      draftId: preferredScratchDraftId(),
    });
    const draftId = scratchpadController.draftId;
    if (!draftId) throw new Error(t('scratchpad_missing_draft'));
    if (
      submitInFlightRef.current
      || scratchpadControllerRef.current !== scratchpadController
    ) {
      await scratchpadController.abandon(draftId, item.refId).catch(() => undefined);
      throw new Error(t('scratchpad_submit_in_progress'));
    }
    const editor = editorRef.current;
    if (!editor) {
      await scratchpadController.abandon(draftId, item.refId).catch(() => undefined);
      throw new Error(t('scratchpad_runtime_unavailable'));
    }
    const reference = { draftId, ref: scratchRefFromDraftItem(item) };
    editor.insertScratchRef(reference);
    editor.focus();
    return reference;
  }, [preferredScratchDraftId, scratchpadController, t]);

  const editAnnotation = useCallback(async (
    current: ComposerScratchReference,
    request: ComposerAnnotationRequest,
  ) => {
    if (submitInFlightRef.current) {
      throw new Error(t('scratchpad_submit_in_progress'));
    }
    if (!scratchpadController) throw new Error(t('scratchpad_runtime_unavailable'));
    if (current.ref.scratchType !== 'annotation') {
      throw new Error(t('annotation_submit_failed'));
    }
    const item = await scratchpadController.stageAnnotation({
      ...request,
      draftId: current.draftId,
    });
    const draftId = scratchpadController.draftId;
    if (!draftId || draftId !== current.draftId) {
      if (draftId) await scratchpadController.abandon(draftId, item.refId).catch(() => undefined);
      throw new Error(t('scratchpad_missing_draft'));
    }
    const replacement = { draftId, ref: scratchRefFromDraftItem(item) };
    const editor = editorRef.current;
    if (
      submitInFlightRef.current
      || scratchpadControllerRef.current !== scratchpadController
      || !editor
      || !editor.replaceScratchRef(current, replacement)
    ) {
      await scratchpadController.abandon(draftId, item.refId).catch(() => undefined);
      throw new Error(t('annotation_submit_failed'));
    }
    publishAnnotationReferenceReplacement(current, replacement);
    editor.focus();
    return replacement;
  }, [scratchpadController, t]);

  // Let other panels in this pane (e.g. the pptx viewer's "add slide to chat"
  // button) drop an image straight into this composer's pending attachments.
  useEffect(() => {
    if (!paneId) return;
    registerComposerImageHandler(paneId, (files) => addFiles(files));
    return () => registerComposerImageHandler(paneId, null);
  }, [paneId, addFiles]);

  // …and put a prompt in it to read and send (an artifact's "Ask Zod to fix").
  useEffect(() => {
    if (!paneId) return;
    registerComposerFillHandler(paneId, (text) => {
      const editor = editorRef.current;
      if (!editor) return;
      editor.replace(text);
      editor.focus();
    });
    return () => registerComposerFillHandler(paneId, null);
  }, [paneId]);

  useEffect(() => {
    if (!paneId) return;
    registerComposerAnnotationHandler(paneId, {
      add: addAnnotation,
      edit: editAnnotation,
    });
    return () => registerComposerAnnotationHandler(paneId, null);
  }, [addAnnotation, editAnnotation, paneId]);
  const { data: installedSkills = [] } = useInstalledSkills(managementOnly ? null : runtimeUrl, workspaceId);
  const { data: installedPrompts = [] } = useInstalledPrompts(managementOnly ? null : runtimeUrl, workspaceId);

  const composerCommands = useMemo(() => {
    if (!nativeHarness) {
      // The agent's own commands and skills: picked, they are typed into the
      // message (with room for any input) and sent to the agent as written.
      const agentCommands = harnessCommands.map((command): SlashCommand => ({
        id: `agent/${command.name}`,
        name: command.name,
        description: command.hint ? `${command.description} ${command.hint}`.trim() : command.description,
        apply: () => {},
        insertText: `/${command.name} `,
      }));
      // An agent that compacts itself on request gets Zod's /compact, marker and all.
      const compacts = selectedHarness?.history_modes?.includes('compact')
        && !harnessCommands.some(command => command.name === 'compact');
      return onCompact && compacts && !isBusy
        ? [createCompactCommand(() => { void onCompact(); }), ...agentCommands]
        : agentCommands;
    }
    const commands = [...BUILT_IN_COMMANDS];
    if (onCompact && !isBusy) {
      commands.push(createCompactCommand(() => { void onCompact(); }));
    }
    // Offered wherever there is a project to schedule into and a runtime to
    // schedule on -- a new chat included. It used to also require a previous
    // message to seed from, which meant the command simply did not exist on
    // the screen people start from, with nothing to say why. Seeding is a
    // convenience: with no history the form opens on the project alone and
    // the instructions get typed there.
    const lastAsk = historyMessages?.at(-1)?.trim();
    if (workspaceId && runtimeUrl) {
      commands.push(
        createScheduleCommand(() =>
          setScheduleSeed({ workspace_id: workspaceId, ...(lastAsk ? { prompt: lastAsk } : {}) }),
        ),
      );
    }
    return commands;
  }, [onCompact, isBusy, workspaceId, runtimeUrl, historyMessages, nativeHarness, harnessCommands, selectedHarness]);

  // Sending temporarily makes Lexical non-editable while the runtime
  // acknowledges the prompt. That protects any next draft from being erased
  // by the accepted-send clear, but it also releases browser focus. Restore
  // focus as soon as the acknowledgement completes so the composer is ready
  // for the next prompt (including another prompt to queue).
  useEffect(() => {
    if (isSubmitting) return;
    editorRef.current?.focus();
  }, [composerDraftKey, composerExpanded, isSubmitting]);

  useEffect(() => {
    effectivePreferencesRef.current = chat.composer_preferences;
    setEffectivePreferences(chat.composer_preferences);
  }, [chat.composer_preferences]);

  // ---------------------------------------------------------------------------
  // Preference management
  // ---------------------------------------------------------------------------

  const updatePreferences = useCallback(
    (patch: Partial<ComposerPreferences>) => {
      const next = { ...effectivePreferencesRef.current, ...patch };
      effectivePreferencesRef.current = next;
      setEffectivePreferences(next);
      onPreferencesChange?.(next);
    },
    [onPreferencesChange],
  );

  // ---------------------------------------------------------------------------
  // Derived state
  // ---------------------------------------------------------------------------

  const selectedMode = effectivePreferences.mode ?? 'edit';
  const selectedLlmId = effectivePreferences.llm_id;
  const incognito = effectivePreferences.incognito === true;
  const autoMode = effectivePreferences.auto_mode === true;
  /** What the dropdown should show: the pair (mode, auto_mode) as one value. */
  const modeSelectValue =
    autoMode && selectedMode === 'edit' ? AUTO_MODE_VALUE : selectedMode;
  const scopedLlms = useMemo(
    () => llms.filter((llm) => (
      typeof llm.incognito === 'boolean' ? llm.incognito === incognito : !incognito
    )),
    [incognito, llms],
  );
  // Retained catalogue rows are presentation, not permission to replace the
  // user's choice. Keep explicit preferences usable during verification; the
  // runtime still validates them when admitting the prompt.
  const activeLlmId = useMemo(
    () => canUseLlms ? resolveValidLlmId(scopedLlms, selectedLlmId) : selectedLlmId ?? null,
    [canUseLlms, scopedLlms, selectedLlmId],
  );
  const disabledMcpServerIds = effectivePreferences.disabled_mcp_server_ids ?? [];

  // If no valid LLM is set yet but the runtime exposes models, pick the first one.
  // The runtime requires a concrete `llm_id` before it will accept a prompt
  // — there is no auto-routing in the local runtime.
  useEffect(() => {
    // An external agent's chat keeps one too, for Zod's sub-agent.
    if (!canUseLlms) return;
    if (scopedLlms.length > 0 && !isLlmIdInRegistry(scopedLlms, selectedLlmId)) {
      if (activeLlmId) updatePreferences({ llm_id: activeLlmId });
    }
  }, [activeLlmId, canUseLlms, selectedLlmId, scopedLlms, updatePreferences]);

  const selectedLlm = useMemo(
    () => (activeLlmId ? scopedLlms.find((l) => l.llm_id === activeLlmId) ?? null : null),
    [activeLlmId, scopedLlms],
  );
  useEffect(() => {
    if (activeLlmId) setShowModelSelectionWarning(false);
  }, [activeLlmId]);

  // Read from `modeSelectValue`, not `selectedMode`: under auto mode the stored
  // mode is still `edit`, so labelling from it left the trigger reading "Ask
  // Permission" while the open list showed Auto selected — the posture on
  // screen disagreeing with the posture in force, which is the whole thing this
  // picker exists to prevent. The icon comes from the same option for the same
  // reason.
  const modeOptions = useMemo(
    () => MODES.map(mode => ({ value: mode.value, icon: mode.icon, label: t(mode.labelKey), description: t(mode.descriptionKey) })),
    [t],
  );

  // Per-model reasoning levels drive the thinking picker; models that don't
  // support reasoning hide it entirely.
  const thinkingLevels = useMemo(
    () =>
      selectedLlm?.supports_reasoning === true && Array.isArray(selectedLlm.reasoning_levels)
        ? selectedLlm.reasoning_levels
        : [],
    [selectedLlm],
  );
  const selectedThinkingLevel = effectivePreferences.thinking_level ?? null;
  const fallbackThinkingLevel = defaultThinkingLevel(thinkingLevels, selectedLlm?.default_reasoning_effort);
  // The picker only offers the model's listed levels (no "off"): whenever the
  // model supports reasoning, the effective level is the persisted one if it is
  // listed, otherwise the catalog default, max when available, or the first listed level.
  const effectiveThinkingLevel = canUseLlms
    ? resolveEffectiveThinkingLevel(thinkingLevels, selectedThinkingLevel, selectedLlm?.default_reasoning_effort)
    : selectedThinkingLevel;
  const thinkingOptions = useMemo(
    () => thinkingLevels.map((level) => {
      const labelKey = THINKING_LEVEL_LABEL_KEYS[level];
      const descriptionKey = THINKING_LEVEL_DESCRIPTION_KEYS[level]
        ?? 'composer_thinking_custom_description';
      return {
        value: level,
        // Fall back to the raw value rather than mislabeling custom model vocabulary.
        label: labelKey ? t(labelKey) : level,
        description: t(descriptionKey),
      };
    }),
    [t, thinkingLevels],
  );

  // Keep the persisted level within the model's listed levels: snap to the
  // catalog default when unset or unsupported, falling back to max when
  // advertised or the first listed level. This keeps the value valid and never
  // offers an "off" state. When the selected model declares no reasoning
  // support, clear any leftover level so it is never transmitted to a model
  // that didn't ask for it. (Guarded on ``selectedLlm`` so a level survives
  // while the model list is still loading.)
  useEffect(() => {
    if (!nativeHarness || !canUseLlms) return;
    if (fallbackThinkingLevel == null) {
      if (selectedLlm != null && selectedThinkingLevel != null) {
        updatePreferences({ thinking_level: null });
      }
      return;
    }
    if (selectedThinkingLevel == null || !thinkingLevels.includes(selectedThinkingLevel)) {
      updatePreferences({ thinking_level: fallbackThinkingLevel });
    }
  }, [canUseLlms, fallbackThinkingLevel, selectedLlm, selectedThinkingLevel, thinkingLevels, updatePreferences, nativeHarness]);

  // ---------------------------------------------------------------------------
  // Input handlers
  // ---------------------------------------------------------------------------

  // ComposerEditor delivers the *literal* user text (including any inline
  // `/skill` / `@path` tokens, expanded from their chip representation via
  // `getTextContent()`). Whitespace is checked only for emptiness; accepted
  // prompts are forwarded byte-for-byte with no token or whitespace rewrite.
  const performEditorSubmit = useCallback(
    async (text: string, admittedFingerprint: string): Promise<boolean> => {
      if (!nativeHarness) {
        if (!externalHarnessReady || !isHarnessCurrent()) {
          toast.error(t('composer_harness_unavailable'));
          return false;
        }
        // Zod's own commands, unless the agent offers one of the same name;
        // /compact has an agent that compacts itself compact its own context.
        const zodCommand = /^\/(compact|schedule|goal)(?=\s|$)/.exec(text.trim())?.[1];
        const agentCompacts = zodCommand === 'compact' && selectedHarness?.history_modes?.includes('compact');
        if (zodCommand && !agentCompacts && !harnessCommands.some(command => command.name === zodCommand)) {
          toast.error(t('composer_harness_unsupported_command'));
          return false;
        }
      }
      // `/goal` is handled here rather than in the slash picker because it
      // takes the rest of the line as its argument, which the picker's
      // side-effect commands do not. Setting a goal also submits the condition
      // as this turn's prompt: a goal whose first turn never runs evaluates
      // nothing, since the evaluator judges only what the transcript shows.
      // Coordinator uses plain conversation even when a command is typed
      // directly instead of selected from the picker.
      const goalCommand = managementOnly ? null : parseGoalCommand(text);
      // What goes back in the box if the submit is rejected. A `/goal` that
      // falls through below replaces `text` with the bare condition, and
      // restoring *that* would hand the user a plain message with the command
      // silently stripped off.
      const restoreText = text;
      // A goal is set against a chat id, and a chat that has never been sent
      // does not have one yet. Rather than refuse, the condition becomes this
      // chat's first message and the goal is remembered until the chat it
      // creates opens and claims it -- which is what `/goal` as an opening
      // move should do, and what setting a goal does anyway: it submits the
      // condition as the turn's prompt. Status and clear need a chat that
      // exists, so those still say so.
      const goalMessages: GoalMessages = {
        cleared: (objective) => t('goal_cleared', { objective }),
        nothingToClear: t('goal_none_to_clear'),
        needsRuntime: t('goal_needs_runtime'),
        tooLong: (length, max) => t('goal_too_long', { length, max }),
        failed: (reason) => t('goal_update_failed', { reason }),
        badBound: (flag, value) => t('goal_bad_bound', { flag, value }),
        noGoalForLimits: t('goal_no_goal_for_limits'),
        needsChat: t('goal_needs_a_chat'),
      };
      // The goal, limits included, travels with this submission, so only the
      // chat it creates can take it -- not another new-chat draft sending the
      // same minute.
      let newChatGoal: NewChatGoal | undefined;
      if (goalCommand && chat.chat_id === '__new__') {
        const planned = newChatGoalFrom(goalCommand, goalMessages);
        if ('error' in planned || !workspaceId) {
          toast.error('error' in planned ? planned.error : goalMessages.needsChat);
          return false;
        }
        newChatGoal = planned.goal;
        toast.message(t('goal_pending', { objective: planned.goal.condition }));
        // Fall through with the condition as the message, so this takes the
        // ordinary submit path -- preferences, attachments, admission and
        // draft clearing all behave exactly as they do for a typed prompt.
        text = planned.goal.condition;
      }
      if (goalCommand && workspaceId && chat.chat_id !== '__new__') {
        const handled = await runGoalCommand(goalCommand, {
          runtimeUrl: workspaceRuntimeUrl,
          workspaceId,
          chatId: chat.chat_id,
          notify: (message) => toast.message(message),
          fail: (message) => toast.error(message),
          strings: {
            none: t('goal_none'),
            facts: (parts) => t('goal_facts', { parts }),
            elapsed: (text) => t('goal_pill_elapsed', { duration: text }),
            tokens: (spent) => t('goal_pill_tokens', { spent }),
            tokensOfBudget: (spent, budget) => t('goal_pill_tokens_budget', { spent, budget }),
            met: (objective) => t('goal_met', { objective }),
            blocked: (reason) => t('goal_blocked', { reason }),
            running: (rounds, max, objective) => t('goal_running', { rounds, max, objective }),
            paused: (rounds, max, objective) => t('goal_paused', { rounds, max, objective }),
            idle: (rounds, max, objective) => t('goal_idle', { rounds, max, objective }),
            reasonSuffix: (reason) => t('goal_reason_suffix', { reason }),
          },
          messages: goalMessages,
        });
        if (handled.clearComposer
          && editorRef.current?.getDocumentFingerprint() === admittedFingerprint) {
          persistComposerDraft('');
          setComposerHasContent(false);
        }
        if (!handled.submitPrompt) return handled.ok;
        // Fall through so the condition runs as this turn's prompt.
        text = handled.submitPrompt;
      }
      if (text.trim() === '/compact') {
        if (!onCompact) {
          return false;
        }
        if ((editorRef.current?.getScratchRefs() ?? []).length > 0) {
          return false;
        }
        const accepted = await onCompact();
        if (accepted && editorRef.current?.getDocumentFingerprint() === admittedFingerprint) {
          persistComposerDraft('');
          setComposerHasContent(false);
        }
        return accepted;
      }
      // Undo/redo may have queued an abandon→restore sequence. Do not race
      // Chat claiming against those manifest transitions.
      await scratchReferenceTransitions.waitForIdle();
      // The text was serialized synchronously at admission. A queued restore
      // can still discover an invalid/foreign claimed ref and remove its node
      // while the queue drains. Never submit that stale canonical token as
      // ordinary user text; let the user review the reconciled document.
      if (editorRef.current?.getDocumentFingerprint() !== admittedFingerprint) {
        toast.error(t('scratchpad_invalid_references'));
        return false;
      }
      const references = editorRef.current?.getScratchRefs() ?? [];
      let referencesUnchanged: boolean;
      try {
        referencesUnchanged = await reconcileScratchReferencesForSubmit(
          references,
          scratchReferenceTransitions,
          async (reference) => {
            try {
              await restoreScratchReference(reference);
            } catch (cause) {
              if (isPermanentScratchReferenceError(cause)) {
                editorRef.current?.removeScratchRef(reference, {
                  suppressTransition: true,
                });
              }
              throw cause;
            }
          },
          () => editorRef.current?.getScratchRefs() ?? [],
        );
      } catch (cause) {
        toast.error(cause instanceof Error ? cause.message : t('scratchpad_abandon_failed'));
        return false;
      }
      // If the user edited typed refs while the queued authenticated
      // reconciliation was in flight, do not pair a stale prompt snapshot
      // with new metadata.
      if (!referencesUnchanged) {
        toast.error(t('scratchpad_invalid_references'));
        return false;
      }
      let scratchpad: ScratchComposerSubmission | null;
      try {
        scratchpad = scratchSubmission(references);
      } catch (cause) {
        toast.error(cause instanceof Error ? cause.message : t('scratchpad_invalid_references'));
        return false;
      }
      if (!text.trim() && !scratchpad) return false;
      if (nativeHarness && !activeLlmId) {
        setShowModelSelectionWarning(true);
        return false;
      }
      const submittedPreferences = {
        ...effectivePreferencesRef.current,
        harness_id: selectedHarnessId,
        // Kept for an external agent too: Zod's sub-agent runs on it.
        llm_id: activeLlmId,
        thinking_level: nativeHarness ? effectiveThinkingLevel : null,
        ...(!nativeHarness ? { incognito: false, auto_mode: false } : {}),
      };
      if (
        effectivePreferencesRef.current.llm_id !== submittedPreferences.llm_id
        || effectivePreferencesRef.current.thinking_level !== submittedPreferences.thinking_level
      ) {
        effectivePreferencesRef.current = submittedPreferences;
        setEffectivePreferences(submittedPreferences);
        onPreferencesChange?.(submittedPreferences);
      }
      // Once the runtime accepts it, a message leaves the composer: its bubble
      // already shows, and saving it can take a moment. It comes back if the
      // runtime then fails to save it. A message with attachments stays until
      // they are claimed with it.
      let clearedOnAdmission = false;
      const onAdmitted = scratchpad ? undefined : () => {
        clearedOnAdmission = editorRef.current?.clearIfUnchanged(admittedFingerprint) ?? false;
        if (clearedOnAdmission) setComposerHasContent(false);
      };
      const accepted = await onSubmit(
        text,
        submittedPreferences,
        scratchpad ?? undefined,
        onAdmitted,
        newChatGoal,
        followUpRef.current,
      ).catch((cause: unknown) => {
        toast.error(cause instanceof Error ? cause.message : t('scratchpad_runtime_unavailable'));
        return false;
      });
      if (!accepted) {
        if (clearedOnAdmission && !editorRef.current?.getText().trim()) {
          editorRef.current?.replace(restoreText);
          setComposerHasContent(true);
        }
        return false;
      }
      if (scratchpad && chat.chat_id !== '__new__') {
        promoteDraftAttachmentPanelsInPane(
          paneId,
          scratchpad.scratchDraftId,
          chat.chat_id,
        );
      }
      persistComposerDraft('');
      setComposerHasContent(false);
      setScratchUploads([]);
      scratchpadController?.reset();
      return true;
    },
    [
      activeLlmId,
      nativeHarness,
      selectedHarnessId,
      externalHarnessReady,
      isHarnessCurrent,
      harnessCommands,
      scratchReferences,
      scratchUploads,
      chat.chat_id,
      effectiveThinkingLevel,
      managementOnly,
      onPreferencesChange,
      onSubmit,
      onCompact,
      paneId,
      persistComposerDraft,
      restoreScratchReference,
      scratchpadController,
      scratchReferenceTransitions,
      t,
      workspaceId,
      workspaceRuntimeUrl,
    ],
  );

  const handleEditorSubmit = useCallback(async (text: string, options?: SubmitOptions): Promise<boolean> => {
    // While a turn runs a message steers into it; with Cmd/Ctrl it queues.
    followUpRef.current = options?.alternate ? 'queue' : 'steer';
    // Admission must be synchronous: parent streaming state only propagates
    // after transport setup, while Scratchpad reconciliation can await IO.
    if (
      submissionBlocked
      || isUploading
      || scratchUploadAbortRef.current.size > 0
      || submitInFlightRef.current
    ) return false;
    submitInFlightRef.current = true;
    setIsSubmitting(true);
    const admittedFingerprint = editorRef.current?.getDocumentFingerprint() ?? '';
    const admittedDraft = editorRef.current?.getSerializedDraft()
      ?? composerEditorInitialDraft;
    persistComposerDraft(admittedDraft);
    try {
      return await performEditorSubmit(text, admittedFingerprint);
    } finally {
      submitInFlightRef.current = false;
      setIsSubmitting(false);
    }
  }, [
    composerEditorInitialDraft,
    isUploading,
    performEditorSubmit,
    persistComposerDraft,
    submissionBlocked,
  ]);

  useEffect(() => {
    if (initialSubmission && initialSubmissionSeed.current?.id !== initialSubmission.id && editorRef.current) {
      // Compare the normalized editor text, not raw Markdown. Capture before
      // model loading so later user edits still cancel automatic submission.
      initialSubmissionSeed.current = { id: initialSubmission.id, text: editorRef.current.getText() };
    }
  }, [initialSubmission, composerDraftKey]);

  useEffect(() => {
    if (!initialSubmission || initialSubmissionStarted.current === initialSubmission.id
      || (nativeHarness ? !activeLlmId : !externalHarnessReady) || isUploading || isSubmitting || isBusy || runtimeStatus !== 'ready') return;
    const editor = editorRef.current;
    if (!editor) return;
    // Uploads are started earlier in this same commit, before React publishes
    // isUploading. Do not consume the native one-shot claim until every initial
    // attachment is staged; failed/cancelled uploads remain an explicit retry.
    if (scratchUploadAbortRef.current.size > 0 || scratchUploads.length > 0) return;
    const attachmentNames = [...(initialSubmission.attachmentNames ?? [])];
    const initialReferences = editor.getScratchRefs().filter(({ ref }) => {
      const index = attachmentNames.indexOf(ref.displayName);
      if (index < 0) return false;
      attachmentNames.splice(index, 1); return true;
    });
    if (attachmentNames.length > 0) return;
    initialSubmissionStarted.current = initialSubmission.id;
    // Persist the editable draft before crossing the native one-shot boundary.
    persistComposerDraft(editor.getSerializedDraft());
    void deliverInitialChatSubmission({
      ...initialSubmission,
      text: initialSubmissionSeed.current?.text ?? initialSubmission.text,
      // Lexical refreshes its imperative handle during ordinary renders.
      // Ownership is the mounted chat, not the identity of that handle.
      isCurrent: () => currentComposerDraftKey.current === composerDraftKey && editorRef.current !== null,
      getText: () => editorRef.current?.getText() ?? '',
      getComparisonText: () => initialReferences.reduce(
        (text, { ref }) => text.replace(ref.token, ''), editorRef.current?.getText() ?? '',
      ),
      getFingerprint: () => editorRef.current?.getDocumentFingerprint() ?? '',
      submit: handleEditorSubmit,
      clear: (fingerprint) => { editorRef.current?.clearIfUnchanged(fingerprint, { preserveScratchRefs: true }); },
    }).catch(() => {
      // IPC may have failed after claiming; never retry automatically. The
      // ordinary composer retains this draft for an explicit user retry.
      toast.error(t('scratchpad_runtime_unavailable'));
    });
  }, [initialSubmission, activeLlmId, nativeHarness, externalHarnessReady, isUploading, scratchUploads, scratchReferences, isSubmitting, isBusy, runtimeStatus, handleEditorSubmit, persistComposerDraft, composerDraftKey, t]);

  // A picked suggestion replaces the draft as typing over it would (undo
  // brings the old one back) and focuses the editor, to read and edit before
  // sending. Each request applies once, and waits while a submission is in
  // flight. The live editor publishes and persists it like any edit: writing
  // the draft store here instead re-rendered ahead of this surface's state,
  // and the transferred-draft restore above remounted the editor without end.
  const appliedFillNonce = useRef<number | null>(null);
  useEffect(() => {
    if (!fillRequest || fillRequest.nonce === appliedFillNonce.current || isSubmitting) return;
    const editor = editorRef.current;
    if (!editor) return;
    appliedFillNonce.current = fillRequest.nonce;
    editor.replace(fillRequest.text);
    editor.focus();
  }, [fillRequest, isSubmitting]);

  const handleComposerExpandedChange = useCallback((expanded: boolean) => {
    // Pending browser uploads reserve an insertion node in the live editor;
    // do not remount that editor until the reservation has resolved.
    if (
      isSubmitting
      || isUploading
      || scratchUploadAbortRef.current.size > 0
    ) return;
    // The persistence plugin is intentionally debounced. Capture a native
    // Lexical snapshot synchronously before changing portal/layout ownership
    // so formatting and typed Scratchpad nodes survive the remount exactly.
    const latestDraft = editorRef.current?.getSerializedDraft()
      ?? composerEditorInitialDraft;
    persistComposerDraft(latestDraft);
    setComposerSurface({
      draftKey: composerDraftKey,
      expanded,
      initialDraft: latestDraft,
      restoreVersion: composerSurface.restoreVersion,
    });
  }, [
    composerDraftKey,
    composerEditorInitialDraft,
    composerSurface.restoreVersion,
    isSubmitting,
    isUploading,
    persistComposerDraft,
  ]);

  const handleFileSelect = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      if (e.target.files) void addFiles(e.target.files);
      e.target.value = '';
    },
    [addFiles],
  );

  // Images and long text become scratchpad attachments. Called from the
  // editor's paste command, ahead of the rich-text paste (PasteInterceptPlugin);
  // the uploads start once the command is done, since they edit the document.
  const handlePaste = useCallback(
    (event: ClipboardEvent): boolean => {
      const paste = event.clipboardData && !submitInFlightRef.current
        ? scratchPasteFrom(event.clipboardData)
        : null;
      if (!paste) return false;
      event.preventDefault();
      const pastedAt = new Date();
      queueMicrotask(() => {
        if (paste.kind === 'images') {
          paste.files.forEach((file, index) => {
            queueScratchUpload(
              file,
              createClipboardImageDisplayName(file.type, pastedAt, index),
              'file',
            );
          });
          return;
        }
        const { text } = paste;
        queueScratchUpload(
          new Blob([text], { type: 'text/plain' }),
          createPasteDisplayName(pastedAt),
          'paste',
          createLongPastePreview(text),
        );
      });
      return true;
    },
    [queueScratchUpload],
  );

  const resetScratchpadDropState = useCallback(() => {
    scratchpadDragDepthRef.current = 0;
    setActiveDropKind(null);
  }, []);

  // Scratchpad drops stage through the runtime. Workspace files only become
  // `@path` mentions, which need an editable editor rather than a runtime.
  const canAcceptComposerDrop = useCallback((kind: ComposerDropKind) => {
    if (isSubmitting || submitInFlightRef.current) return false;
    return kind === 'workspace-files'
      ? Boolean(workspaceId) && !isCompacting
      : Boolean(scratchpadController);
  }, [isCompacting, isSubmitting, scratchpadController, workspaceId]);

  const handleComposerDragEnter = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    const kind = resolveComposerDropKind(event.dataTransfer);
    if (!kind) return;
    event.preventDefault();
    event.stopPropagation();
    if (!canAcceptComposerDrop(kind)) {
      event.dataTransfer.dropEffect = 'none';
      return;
    }
    scratchpadDragDepthRef.current += 1;
    event.dataTransfer.dropEffect = 'copy';
    setActiveDropKind(kind);
  }, [canAcceptComposerDrop]);

  const handleComposerDragOver = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    const kind = resolveComposerDropKind(event.dataTransfer);
    if (!kind) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = canAcceptComposerDrop(kind) ? 'copy' : 'none';
  }, [canAcceptComposerDrop]);

  const handleComposerDragLeave = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    if (
      scratchpadDragDepthRef.current === 0
      && resolveComposerDropKind(event.dataTransfer) === null
    ) return;
    event.stopPropagation();
    scratchpadDragDepthRef.current = Math.max(0, scratchpadDragDepthRef.current - 1);
    if (scratchpadDragDepthRef.current === 0) setActiveDropKind(null);
  }, []);

  const handleComposerDrop = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    const kind = resolveComposerDropKind(event.dataTransfer);
    if (!kind) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'copy';
    resetScratchpadDropState();

    if (kind === 'workspace-files') {
      if (!canAcceptComposerDrop(kind)) return;
      const drag = readWorkspaceFileDrag(
        event.dataTransfer.getData(WORKSPACE_FILE_DRAG_TYPE),
        workspaceId ?? '',
      );
      if (drag) editorRef.current?.mentionPaths(drag.paths);
      else toast.error(t('composer_drop_other_project'));
      return;
    }
    if (!scratchpadController) {
      toast.error(t('scratchpad_runtime_unavailable'));
      return;
    }
    if (isSubmitting || submitInFlightRef.current) {
      toast.error(t('scratchpad_submit_in_progress'));
      return;
    }
    if (kind === 'files') {
      const dropped = partitionDroppedLocalItems(
        event.dataTransfer,
        (file) => getElectronAPI().resolveDroppedFilePath(file),
      );
      addFiles(dropped.files);
      if (dropped.unresolvedFolderNames.length > 0) {
        toast.error(t('scratchpad_folder_drop_failed'));
      }
      if (dropped.folders.length > 0) {
        if (!localPathAttachmentsEnabled) {
          toast.error(t('scratchpad_folder_drop_unavailable'));
          return;
        }
        void (async () => {
          for (const folder of dropped.folders) {
            await handleScratchpadSelection({
              kind: 'local_path',
              scratchType: 'folder',
              path: folder.path,
              displayName: folder.displayName,
            });
          }
        })().catch((cause: unknown) => {
          toast.error(
            cause instanceof Error ? cause.message : t('scratchpad_folder_drop_failed'),
          );
        });
      }
      return;
    }

    const payload = readChatDragPayload(event.dataTransfer);
    // The composer consumed this drop. Clearing the custom payload prevents
    // Dockview's outer fallback from also opening the Chat as another pane.
    try {
      event.dataTransfer.clearData(CHAT_DRAG_MIME_TYPE);
    } catch {
      // Some platform drag sources expose read-only transfer stores on drop.
    }
    if (!payload) {
      toast.error(t('scratchpad_conversation_add_failed'));
      return;
    }
    if (payload.chatId === scratchpadClaimChatId) {
      toast.error(t('scratchpad_conversation_current_not_allowed'));
      return;
    }
    void handleScratchpadSelection({
      kind: 'conversation',
      scratchType: 'conversation',
      sourceChatId: payload.chatId,
      displayName: t('scratchpad_previous_conversation'),
    }).catch((cause: unknown) => {
      toast.error(
        cause instanceof Error ? cause.message : t('scratchpad_conversation_add_failed'),
      );
    });
  }, [
    addFiles,
    canAcceptComposerDrop,
    handleScratchpadSelection,
    isSubmitting,
    localPathAttachmentsEnabled,
    resetScratchpadDropState,
    scratchpadClaimChatId,
    scratchpadController,
    t,
    workspaceId,
  ]);

  // ---------------------------------------------------------------------------
  // Selector handlers
  // ---------------------------------------------------------------------------

  const handleModeChange = useCallback(
    (value: ComposerMode) => {
      // Auto is `edit` with the reviewer switched on. Picking any other mode
      // switches it back off, so the posture shown is always the posture in
      // force — an auto_mode left set behind a "Bypass Permission" label would
      // be exactly the kind of hidden state this picker exists to remove.
      if (value === AUTO_MODE_VALUE) {
        updatePreferences({ mode: 'edit', auto_mode: true });
        return;
      }
      updatePreferences({ mode: value, auto_mode: false });
    },
    [updatePreferences],
  );

  const handleLlmChange = useCallback(
    (value: string, effort?: string) => {
      setShowModelSelectionWarning(false);
      updatePreferences({ llm_id: value || null, ...(effort !== undefined ? { thinking_level: effort } : {}) });
    },
    [updatePreferences],
  );

  const handleIncognitoChange = useCallback(
    (checked: boolean) => {
      updatePreferences({ incognito: checked, llm_id: null });
    },
    [updatePreferences],
  );

  const handleThinkingChange = useCallback(
    (value: string) => {
      updatePreferences({ thinking_level: value || null });
    },
    [updatePreferences],
  );

  // Per-chat enable/disable of a real MCP server. The key is the runtime
  // server_id (runtime-managed) or the config alias (global/workspace) — both live in
  // the same disabled_mcp_server_ids list; the runtime filters each namespace.
  // Disabling here hides the server from THIS chat only; the shared pool
  // connection stays up for other chats.
  const handleServerToggle = useCallback(
    (serverKey: string, checked: boolean) => {
      const next = checked
        ? disabledMcpServerIds.filter((id) => id !== serverKey)
        : Array.from(new Set([...disabledMcpServerIds, serverKey]));
      updatePreferences({ disabled_mcp_server_ids: next });
    },
    [disabledMcpServerIds, updatePreferences],
  );

  const llmSelectValue = activeLlmId ?? '';
  const sendDisabled =
    (!composerHasContent || isUploading || isSubmitting || submissionBlocked || (!nativeHarness && !externalHarnessReady));
  // One button, by what the user can do next: send (↑); stop (■) a running
  // turn; play (▶) a turn that ended early. Typing always makes it send,
  // which queues the message while a turn runs.
  // Mode and model remain in the lower rail. Inside the composer card, CSS
  // places this rail beside the input actions as one row. As the rail narrows,
  // globals.css compacts it before it wraps. A resting composer (non-git chats,
  // as T3 Code's) moves the rail into the strip tucked under the card.
  const lowerControls = (
    <div
      className={cn(
        'flex min-w-0 flex-wrap items-center px-1',
        compact ? 'gap-x-1 gap-y-1' : 'gap-x-2 gap-y-1',
      )}
      data-composer-lower-controls
    >
      {/* Left: selectors. They share one line (flex-1 never forces the
          rail to wrap) until globals.css lets them wrap individually. */}
      <div className="flex min-w-0 flex-1 items-center gap-1" data-composer-selectors>
        {showHarnessPicker && <HarnessPicker
          harnesses={harnessCatalog.harnesses}
          value={selectedHarnessId}
          // A chat may change harness between turns; the next one hands it what it missed.
          locked={isBusy || isSubmitting}
          disabled={!harnessCatalog.canUse}
          onChange={harnessId => {
            if (!harnessCatalog.isCurrent() || !harnessCatalog.harnesses.some(harness => harness.id === harnessId && harness.available)) return;
            // Option ids belong to one agent, so another harness starts from its own defaults.
            updatePreferences({ harness_id: harnessId, auto_mode: false, incognito: false, harness_options: {} });
          }}
        />}
        {!nativeHarness && (
          <HarnessOptionPickers
            options={harnessOptions.options}
            values={effectivePreferences.harness_options ?? {}}
            onRefresh={harnessOptions.refresh}
            isRefreshing={harnessOptions.isFetching}
            isLoading={harnessOptions.isLoading}
            error={harnessOptions.error}
            harnessLabel={selectedHarness?.label ?? selectedHarnessId}
            disabled={isSubmitting}
            onChange={(optionId, value) => updatePreferences({
              harness_options: { ...(effectivePreferencesRef.current.harness_options ?? {}), [optionId]: value },
            })}
            planning={effectivePreferences.mode === 'plan'}
            onModeChange={(optionId, value, isPlan) => {
              const current = effectivePreferencesRef.current;
              updatePreferences({
                harness_options: { ...(current.harness_options ?? {}), [optionId]: value },
                // Zod's Plan mode is the agent's plan mode, so they change together.
                mode: isPlan ? 'plan' : current.mode === 'plan' ? 'edit' : current.mode,
              });
            }}
          />
        )}
        {/* Mode selector */}
        {nativeHarness && !managementOnly && (
          <ComposerOptionSelect
            value={modeSelectValue}
            options={modeOptions}
            onChange={value => handleModeChange(value as ComposerMode)}
          />
        )}

        {/* LLM selector: its name is what truncates when the rail is short. */}
        {nativeHarness && <ModelPicker llms={scopedLlms}
          showModelBrand={managementOnly}
          className="min-w-0"
          value={llmSelectValue}
          onChange={handleLlmChange}
          onRefresh={onRefreshLlms}
          isRefreshing={isRefreshingLlms}
          readOnly={!canUseLlms}
          canRefresh={canRefreshLlms}
          thinkingOptions={thinkingOptions}
          thinkingValue={effectiveThinkingLevel}
          onThinkingChange={handleThinkingChange}
        />}

        {/* Incognito follows the model: editable on New Chat, informational
            afterward. A toggle like the controls beside it, marked with a
            mask rather than a shield, which the approval modes use. */}
        {nativeHarness && incognitoControlVariant === 'toggle' && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  aria-pressed={incognito}
                  onClick={() => handleIncognitoChange(!incognito)}
                  className={cn(
                    'zod-chat-composer-control shrink-0 font-normal shadow-none',
                    // On is tinted and edged, so it never reads as a hover.
                    incognito
                      ? 'bg-primary/10 text-primary ring-1 ring-inset ring-primary/25 hover:bg-primary/15 hover:text-primary'
                      : 'text-foreground/70 dark:text-muted-foreground hover:bg-hover hover:text-foreground dark:hover:text-foreground',
                  )}
                  data-composer-incognito={incognito ? 'on' : 'off'}
                />
              }
            >
              <VenetianMask aria-hidden data-composer-incognito-icon />
              {/* Hidden, not removed, when the rail is short: it stays the name. */}
              <span data-composer-incognito-label>{t('incognito')}</span>
            </TooltipTrigger>
            <TooltipContent side="top" className="max-w-[320px] text-xs">
              {t('incognito_description')}
            </TooltipContent>
          </Tooltip>
        )}

        {/* The mask is an indicator, not a control: show it only when
            this chat is actually incognito. Showing it on every chat
            would imply every conversation is private when it isn't. */}
        {nativeHarness && incognitoControlVariant === 'icon' && incognito && (
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  role="img"
                  tabIndex={0}
                  aria-label={t('incognito')}
                  className="zod-chat-composer-control inline-flex h-7 w-7 items-center justify-center rounded-md text-primary"
                />
              }
            >
              <VenetianMask className="size-3.5" aria-hidden />
            </TooltipTrigger>
            <TooltipContent side="top" className="max-w-[320px] text-xs">
              {t('incognito_description')}
            </TooltipContent>
          </Tooltip>
        )}
        {showModelSelectionWarning && (
          <span
            role="alert"
            aria-live="polite"
            className="inline-flex h-7 min-w-0 items-center truncate text-xs font-medium text-warning"
          >
            {t('select_model_before_sending')}
          </span>
        )}
        {localGatewayUnavailable && (
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  role="img"
                  tabIndex={0}
                  aria-label={`${notificationCopy.network.title(connectivityKey)}. ${notificationCopy.network.message(connectivityKey)}`}
                  className="inline-flex h-7 w-7 shrink-0 items-center justify-center text-destructive"
                />
              }
            >
              <CircleAlertIcon className="h-3.5 w-3.5" aria-hidden />
            </TooltipTrigger>
            <TooltipContent side="top" className="max-w-[220px] text-xs">
              <div className="font-medium text-foreground">
                {notificationCopy.network.title(connectivityKey)}
              </div>
              <div className="text-muted-foreground">
                {notificationCopy.network.message(connectivityKey)}
              </div>
            </TooltipContent>
          </Tooltip>
        )}
      </div>
    </div>
  );

  const composerAction: 'send' | 'stop' | 'resume' = composerHasContent
    ? 'send'
    : isBusy
      ? 'stop'
      : nativeHarness && onResume && !isSubmitting ? 'resume' : 'send';

  return (
    <div className="zod-chat-composer ph-no-capture bg-transparent" {...wakeHandlers}>
      <div className={cn(
        'mx-auto flex w-full flex-col px-2',
        compact ? 'max-w-3xl gap-0.5' : 'max-w-chat gap-1',
      )}>
        <QueuedPrompts queuedPrompts={queuedPrompts} steeringPrompts={steeringPrompts}
          isBusy={isBusy} held={queueHeld} runtimeUrl={runtimeUrl} workspaceId={workspaceId}
          onRemove={onRemoveQueuedPrompt} onResume={onResumePromptQueue}
          onSteer={onSteerQueuedPrompt} />
        {topAccessory}
        {inputAccessory}
        <ComposerExpansionSurface
          open={composerExpanded}
          onOpenChange={handleComposerExpandedChange}
          ariaLabel={t('composer_expanded_title')}
          collapseLabel={t('composer_collapse')}
          toolbarContainerRef={setComposerToolbarContainer}
        >
        {/* The slash and @ menu, and an agent's question, dock in the slot on the
            card's top edge (T3 Code's attached drawer). The slot sits outside the
            card, so its blur sees the transcript, and out of the layout, so opening
            it moves nothing. */}
        <div
          data-composer-drawer-host
          className={cn('relative', composerExpanded && 'flex min-h-0 flex-1 flex-col')}
        >
          {!composerExpanded && (
            <div data-composer-drawer-slot className="absolute inset-x-4 bottom-full z-10" />
          )}
        <form
          ref={composerFrameRef}
          className={cn(
            'flex flex-col',
            compact ? 'gap-0.5' : 'gap-1',
            // One card, as the proposal and T3 Code have it: the editor on
            // top, then mode, model and the input actions on one row.
            !composerExpanded && 'zod-chat-composer-frame',
            composerExpanded && 'min-h-0 flex-1 gap-2',
          )}
          data-composer-unified-actions={!composerExpanded ? '' : undefined}
          data-composer-resting={composerResting ? '' : undefined}
          onSubmit={(e) => e.preventDefault()}
        >
          {/* Input box: editor + inline send */}
          {/* ph-no-capture: blocks PostHog session recording / autocapture for
              the composer subtree. Draft text must not reach analytics
              (contenteditable is NOT covered by maskAllInputs), and rrweb
              otherwise serializes every Lexical DOM mutation per keystroke. */}
          <div className={cn(
            'zod-chat-composer-layout-shell relative flex flex-col',
            composerExpanded && 'min-h-0 flex-1',
          )}>
            <div
              className={cn(
                'zod-chat-composer-panel ph-no-capture relative',
                'flex flex-col overflow-hidden rounded-(--radius) border border-border/50 bg-background shadow-[0_2px_12px_hsl(0_0%_0%/0.04),0_1px_3px_hsl(0_0%_0%/0.03)] dark:shadow-[0_6px_20px_-4px_hsl(0_0%_0%/0.28),0_2px_4px_hsl(0_0%_0%/0.25),inset_0_1px_0_hsl(0_0%_100%/0.03)] transition-[border-color,box-shadow] duration-150 ease-out motion-reduce:transition-none',
                'dark:border-border/40',
                prominentInput && !composerExpanded && 'zod-chat-composer-prominent-surface',
                activeDropKind && 'border-ring ring-2 ring-ring/20',
                composerExpanded && 'min-h-0 flex-1',
              )}
              data-scratchpad-drop-active={activeDropKind ?? undefined}
              data-composer-drop-zone
              onDragEnter={handleComposerDragEnter}
              onDragOver={handleComposerDragOver}
              onDragLeave={handleComposerDragLeave}
              onDrop={handleComposerDrop}
            >
            {(scratchReferences.length > 0 || scratchUploads.length > 0) && (
              <AttachmentGroup
                className="px-3 pt-2"
                aria-label={t('scratchpad')}
                role="list"
                data-scratchpad-attachment-tray
              >
                {scratchReferences.map((reference) => (
                  <ScratchpadAttachmentChip
                    key={`${reference.draftId}:${reference.ref.scratchType}:${reference.ref.refId}`}
                    reference={reference}
                    controller={scratchpadController}
                    removeLabel={t('scratchpad_remove_attachment', {
                      name: reference.ref.displayName,
                    })}
                    disabled={isSubmitting || isCompacting}
                    onOpen={
                      !isSubmitting && canOpenScratchReference(reference)
                        ? () => openScratchReference(reference)
                        : undefined
                    }
                    onRemove={(item) => {
                      if (!submitInFlightRef.current) editorRef.current?.removeScratchRef(item);
                    }}
                  />
                ))}
                {scratchUploads.map((upload) => (
                  <Attachment
                    key={upload.id}
                    state={upload.status === 'uploading' ? 'uploading' : 'error'}
                    size="xs"
                    className="max-w-52"
                    title={`${upload.displayName}\n${upload.error ?? ''}`.trim()}
                    role="listitem"
                  >
                    <PendingScratchUploadMedia upload={upload} />
                    <AttachmentContent>
                      <AttachmentTitle>{upload.displayName}</AttachmentTitle>
                      <AttachmentDescription>
                        {upload.status === 'uploading'
                          ? upload.progress == null
                            ? t('scratchpad_uploading')
                            : `${t('scratchpad_uploading')} · ${upload.progress}%`
                          : upload.error}
                      </AttachmentDescription>
                    </AttachmentContent>
                    <AttachmentActions>
                    {upload.status === 'uploading' ? (
                      <AttachmentAction
                        type="button"
                        aria-label={t('scratchpad_cancel_attachment', { name: upload.displayName })}
                        disabled={isSubmitting || isCompacting}
                        onClick={() => cancelScratchUpload(upload.id)}
                      >
                        <XIcon size="1em" />
                      </AttachmentAction>
                    ) : (
                      <>
                        <AttachmentAction
                          type="button"
                          aria-label={t('scratchpad_retry_attachment', { name: upload.displayName })}
                          disabled={isSubmitting || isCompacting}
                          onClick={() => retryScratchUpload(upload)}
                        >
                          <RotateCcwIcon size="1em" />
                        </AttachmentAction>
                        <AttachmentAction
                          type="button"
                          aria-label={t('scratchpad_dismiss_attachment', { name: upload.displayName })}
                          disabled={isSubmitting || isCompacting}
                          onClick={() => dismissScratchUpload(upload.id)}
                        >
                          <XIcon size="1em" />
                        </AttachmentAction>
                      </>
                    )}
                    </AttachmentActions>
                  </Attachment>
                ))}
              </AttachmentGroup>
            )}
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={handleFileSelect}
            />

            <div className={cn(
              'flex items-center',
              prominentInput && !composerExpanded && 'items-end',
              composerExpanded && 'min-h-0 flex-1 items-end',
            )} data-composer-editor-row>
              <div
                className={cn('min-w-0 flex-1', composerExpanded && 'min-h-0 self-stretch')}
                data-composer-editor
              >
                <ComposerEditor
                  key={`${composerDraftKey}:${composerExpanded ? 'expanded' : 'inline'}:${composerSurface.restoreVersion}`}
                  ref={editorRef}
                  className={cn(
                    'zod-chat-composer-input',
                    composerExpanded && 'min-h-[42vh]',
                  )}
                  compact={compact && !composerExpanded}
                  prominent={prominentInput && !composerExpanded}
                  placeholder={
                    isBusy
                      ? t('composer_steer_placeholder')
                      : inputPlaceholder ?? t('composer_type_for_commands')
                  }
                  suggestion={isBusy ? null : suggestion}
                  skills={installedSkills}
                  bots={mentionBots}
                  onBotsOpen={refreshBots}
                  prompts={installedPrompts}
                  workspaceId={workspaceId}
                  disabled={isSubmitting || isCompacting}
                  historyMessages={historyMessages}
                  initialText={composerEditorInitialDraft}
                  onSubmit={handleEditorSubmit}
                  onContentPresenceChange={setComposerHasContent}
                  onDraftChange={persistComposerDraft}
                  registerDraftLifecycle={registerComposerDraftLifecycle}
                  onPaste={handlePaste}
                  onScratchRefPresenceChange={handleScratchReferencePresenceChange}
                  onScratchRefsChange={setScratchReferences}
                  maxHeight={composerExpanded ? 480 : 160}
                  submitOnEnter={!composerExpanded}
                  toolbarContainer={composerExpanded ? composerToolbarContainer : null}
                  commands={managementOnly ? [] : composerCommands}
                  updatePreferences={updatePreferences}
                />
              </div>
              <div
                className={cn(
                  'flex shrink-0 items-center',
                  prominentInput && !composerExpanded
                    ? 'gap-1.5 p-2'
                    : compact && !composerExpanded
                      ? 'gap-1 p-1'
                      : 'gap-2 p-2',
                )}
                data-composer-input-actions
              >
                {/* The context ring sits with the input actions, as T3's meter
                    does, so it stays beside them when the composer rests. */}
                {!managementOnly && <ChatContextIndicator
                  modelContextLength={nativeHarness ? selectedLlm?.context_length ?? null : null}
                  runtimeUrl={runtimeUrl}
                  onCompact={nativeHarness && onCompact ? () => { void onCompact(); } : undefined}
                  compactDisabled={isBusy || Boolean(isCompacting)}
                />}
                {!managementOnly && <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        // Attachments reach an external agent as saved files too.
                        disabled={isSubmitting || !workspaceId || !runtimeUrl}
                        className="zod-chat-composer-control rounded-full text-muted-foreground shadow-none hover:bg-hover hover:text-foreground"
                        title={t('scratchpad_add')}
                        aria-label={t('scratchpad_add')}
                        data-composer-add-menu
                      />
                    }
                  >
                    <PaperclipIcon data-icon="inline-start" aria-hidden />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" side="top" className="w-56">
                    <DropdownMenuGroup>
                      <DropdownMenuLabel>{t('scratchpad_add')}</DropdownMenuLabel>
                      {scratchProvidersQuery.isPending && (
                        <DropdownMenuItem disabled>
                          <LoaderIcon size="1em" className="animate-spin" />
                          <span>{t('scratchpad_providers_loading')}</span>
                        </DropdownMenuItem>
                      )}
                      {scratchProvidersQuery.data !== undefined && registeredScratchpadProviders.map((adapter) => {
                        const availability = scratchProviderAvailability[adapter.descriptor.id];
                        const isAvailable = scratchpadController !== null && availability?.available === true;
                        const unavailableReason = availability?.reason
                          ?? (availability ? t('scratchpad_runtime_unavailable') : t('scratchpad_providers_loading'));
                        const Icon = adapter.descriptor.id === 'local'
                          ? PaperclipIcon
                          : adapter.descriptor.id === 'local_folder'
                            ? FolderIcon
                            : adapter.descriptor.id === 'conversation'
                              ? MessageSquareText
                              : PlusIcon;
                        const label = adapter.descriptor.id === 'local'
                          ? t('scratchpad_local_file')
                          : adapter.descriptor.id === 'local_folder'
                            ? t('scratchpad_local_folder')
                            : adapter.descriptor.id === 'conversation'
                              ? t('scratchpad_previous_conversation')
                              : adapter.descriptor.label;
                        const description = adapter.descriptor.id === 'local'
                          ? t('scratchpad_local_file_description')
                          : adapter.descriptor.id === 'local_folder'
                            ? t('scratchpad_local_folder_description')
                            : adapter.descriptor.id === 'conversation'
                              ? t('scratchpad_conversation_description')
                              : null;
                        return (
                          <DropdownMenuItem
                            key={adapter.descriptor.id}
                            aria-disabled={!isAvailable}
                            className={cn(!isAvailable && 'opacity-60')}
                            onSelect={(event) => {
                              if (!isAvailable) {
                                event.preventDefault();
                                return;
                              }
                              openScratchpadProvider(adapter);
                            }}
                          >
                            <Icon />
                            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                              <span className="font-medium">{label}</span>
                              <span className="line-clamp-2 text-xs leading-snug text-muted-foreground">
                                {isAvailable ? description : unavailableReason}
                              </span>
                            </span>
                          </DropdownMenuItem>
                        );
                      })}
                      {scratchProvidersQuery.data !== undefined
                        && !scratchProviderLoadError
                        && registeredScratchpadProviders.some((adapter) => (
                          scratchProviderAvailability[adapter.descriptor.id]?.available !== true
                        )) && (
                          <DropdownMenuItem
                            disabled={scratchProvidersQuery.isFetching}
                            onSelect={(event) => {
                              event.preventDefault();
                              void scratchProvidersQuery.refetch();
                            }}
                          >
                            {scratchProvidersQuery.isFetching
                              ? <LoaderIcon size="1em" className="animate-spin" />
                              : <RotateCcwIcon size="1em" />}
                            <span>{t('scratchpad_providers_refresh')}</span>
                          </DropdownMenuItem>
                        )}
                      {scratchProviderLoadError && (
                        <>
                          <div
                            role="alert"
                            className="mx-2 my-1 rounded-md bg-destructive/10 px-2 py-1.5 text-xs text-destructive"
                            title={scratchProviderLoadError}
                          >
                            <div className="font-medium">{t('scratchpad_providers_load_failed')}</div>
                            <div className="mt-0.5 line-clamp-2 opacity-90">{scratchProviderLoadError}</div>
                          </div>
                          <DropdownMenuItem
                            disabled={scratchProvidersQuery.isFetching}
                            onSelect={(event) => {
                              event.preventDefault();
                              void scratchProvidersQuery.refetch();
                            }}
                          >
                            {scratchProvidersQuery.isFetching
                              ? <LoaderIcon size="1em" className="animate-spin" />
                              : <RotateCcwIcon size="1em" />}
                            <span>{t('retry')}</span>
                          </DropdownMenuItem>
                        </>
                      )}
                    </DropdownMenuGroup>
                    {/* A capture of an app window, attached like a file. */}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      disabled={isSubmitting || !scratchpadController}
                      onSelect={() => setAppShotOpen(true)}
                      data-composer-app-shot
                    >
                      <ScanLine data-icon="inline-start" aria-hidden />
                      <span>{t('app_shot_action')}</span>
                    </DropdownMenuItem>
                    {/* The chat's tools and skills: set up here rather than
                        from a button of their own on the composer's row. */}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem disabled={!nativeHarness} onSelect={() => setToolsOpen(true)} data-composer-tools>
                      <SlidersHorizontalIcon size="1em" data-icon="inline-start" aria-hidden />
                      <span>{t('tools_skills')}</span>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>}
                {!managementOnly && showExpandButton && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    disabled={isSubmitting || isCompacting}
                    className="zod-chat-composer-control rounded-full text-muted-foreground shadow-none hover:bg-hover hover:text-foreground"
                    onClick={() => handleComposerExpandedChange(!composerExpanded)}
                    title={t(composerExpanded ? 'composer_collapse' : 'composer_expand')}
                    aria-label={t(composerExpanded ? 'composer_collapse' : 'composer_expand')}
                    data-composer-expand
                  >
                    {composerExpanded
                      ? <Minimize2 data-icon="inline-start" aria-hidden />
                      : <Maximize2 data-icon="inline-start" aria-hidden />}
                  </Button>
                )}
                {runtimeStatus === 'starting' && (
                  <LoaderIcon className="h-3 w-3 animate-spin text-muted-foreground/60" />
                )}
                <Button
                  type="button"
                  size="sm"
                  className={cn(
                    'zod-chat-composer-send',
                    // No edge: the default button's border-primary rings the fill.
                    // Nothing to send is a neutral well with a muted arrow (T3's new design), not a faded accent.
                    'flex h-7 w-7 items-center justify-center rounded-full border-transparent text-xs font-semibold shadow-none not-disabled:inset-shadow-none disabled:opacity-100 transition-[background-color,color,opacity] duration-150 ease-out motion-reduce:transition-none',
                    composerAction === 'stop'
                      ? 'bg-transparent text-destructive hover:bg-hover hover:text-destructive'
                      : composerAction === 'resume' || (composerHasContent && !isUploading && activeLlmId)
                        // T3's send keeps the button's top highlight and a drop tinted by its fill.
                        ? 'bg-primary text-primary-foreground shadow-xs shadow-primary/24 not-disabled:inset-shadow-[0_1px_--theme(--color-white/16%)]'
                        : 'bg-foreground/12 text-muted-foreground',
                  )}
                  onClick={composerAction === 'stop' ? onStop : composerAction === 'resume' ? onResume : (event) => {
                    const editor = editorRef.current;
                    const text = editor?.getText() ?? '';
                    const fingerprint = editor?.getDocumentFingerprint() ?? '';
                    const alternate = event.metaKey || event.ctrlKey;
                    void handleEditorSubmit(text, { alternate }).then((accepted) => {
                      if (accepted) {
                        editorRef.current?.clearIfUnchanged(fingerprint, {
                          preserveScratchRefs: true,
                        });
                      }
                    });
                  }}
                  disabled={composerAction === 'stop' ? false : composerAction === 'resume' ? isCompacting : sendDisabled || isCompacting}
                  aria-label={
                    composerAction === 'stop'
                      ? t('stop_generating')
                      : composerAction === 'resume'
                        ? t('turn_resume')
                        : isBusy ? t('steer_message') : t('send_message')
                  }
                  data-composer-action={composerAction}
                >
                  {composerAction === 'stop' && <SquareIcon className="h-3.5 w-3.5" fill="currentColor" aria-hidden />}
                  {composerAction === 'resume' && (
                    <PlayIcon className="h-3.5 w-3.5 translate-x-px" fill="currentColor" aria-hidden />
                  )}
                  {composerAction === 'send' && <ArrowUpIcon className="h-4 w-4" />}
                </Button>
              </div>
            </div>
            {activeDropKind && (
              <div
                role="status"
                aria-live="polite"
                className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-[inherit] surface-glass"
                data-composer-drop-overlay
              >
                <div className="flex items-center gap-2 rounded-md border bg-muted px-4 py-3 text-sm font-medium text-foreground shadow-xs">
                  {activeDropKind === 'conversation' && <MessageSquareText aria-hidden />}
                  {activeDropKind === 'workspace-files' && <AtSignIcon size="1em" aria-hidden />}
                  {activeDropKind === 'files' && <PaperclipIcon size="1em" aria-hidden />}
                  <span>
                    {activeDropKind === 'conversation' && t('scratchpad_drop_conversation')}
                    {activeDropKind === 'workspace-files' && t('composer_drop_workspace_files')}
                    {activeDropKind === 'files' && t('drop_files_prompt')}
                  </span>
                </div>
              </div>
            )}
            </div>
          </div>

          {!composerResting && lowerControls}
        </form>
        </div>
        </ComposerExpansionSurface>
        {(composerResting || runContext) && (
          <RunContextStrip controls={composerResting ? lowerControls : undefined}>{runContext}</RunContextStrip>
        )}
      </div>

      {/* Keep native tool diagnostics mounted for Zod chats. */}
      {nativeHarness && !managementOnly && <ToolsSkillsDialog
        open={toolsOpen}
        onOpenChange={setToolsOpen}
        chat={chat}
        runtimeUrl={runtimeUrl}
        disabledServerIds={disabledMcpServerIds}
        onToggleServer={handleServerToggle}
      />}
      <ConversationScratchpadDialog
        open={conversationOpen}
        onOpenChange={(open) => {
          if (!submitInFlightRef.current || !open) setConversationOpen(open);
        }}
        runtimeUrl={runtimeUrl}
        workspaceId={workspaceId}
        controller={scratchpadController}
        currentChatId={scratchpadClaimChatId}
        disabled={isSubmitting || isCompacting}
        onSelect={selectConversation}
      />
      <AppShotDialog
        open={appShotOpen}
        onOpenChange={handleAppShotOpenChange}
        disabled={isSubmitting || !scratchpadController}
        onAttach={attachAppShot}
      />
      {scheduleSeed && runtimeUrl && (
        <CreateScheduledTaskModal
          runtimeUrl={runtimeUrl}
          prefill={scheduleSeed}
          onClose={() => setScheduleSeed(null)}
        />
      )}
    </div>
  );
});
