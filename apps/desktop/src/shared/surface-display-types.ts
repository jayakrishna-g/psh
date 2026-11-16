export type DockPaneToolId =
  | 'tasks'
  | 'terminal'
  | 'git'
  | 'browser'
  | 'plan'
  | 'artifacts'
  | 'todo'
  | 'memory'
  | 'subagent'
  | 'background'
  | 'monitor'
  | 'files'
  | 'mcpApp';

export type DockSurfacePanelParams = {
  paneId: string;
  workspaceId: string;
  chatId: string;
  attachPtyId?: string;
  terminalName?: string;
  /** Selected agent background shell; output stays in the chat stream store. */
  backgroundShellId?: string;
  /** Child task selected from a task monitor. */
  subagentTaskId?: string;
  /** Selected task in the unified Tasks panel. */
  taskId?: string;
  /** Artifacts tab only: the artifact on screen; absent shows the chat's list. */
  artifactId?: string;
  gitLoadNonce?: number;
  /** Repository-scoped working-tree or historical diff shown in the Git workbench. */
  gitFile?: import('./git-types').GitFile;
  gitCommit?: import('./git-types').GitGraphCommit;
  repositoryPath?: string;
  /** Workspace-relative path owned by a persisted file surface. */
  filePath?: string;
  fileLocation?: { line?: number; column?: number; requestId: string };
  /** SSH host whose current Desktop-owned connection log this transient surface displays. */
  connectionLogHostId?: string;
  /** Display-only path for the host-scoped connection log. */
  connectionLogPath?: string;
  /** File tabs only: the in-memory editor buffer differs from the saved revision. */
  fileDirty?: boolean;
  /** File tabs only: show the local confirmation before discarding an unsaved buffer. */
  fileCloseRequested?: boolean;
  /** Chat-owned immutable attachment rendered by a dynamic side-panel tab. */
  attachmentRefId?: string;
  /** Open composer attachment staged in a Scratchpad draft. */
  attachmentDraftId?: string;
  attachmentName?: string;
  attachmentMediaType?: string;
  attachmentSizeBytes?: number;
  browserUrl?: string;
  favicon?: string;
  /** Browser tabs only: the page is loading, so the tab shows a spinner. */
  browserLoading?: boolean;
  /**
   * Chat tabs only: the chat another conversation's workbench hosts. Kept
   * apart from `workspaceId`/`chatId`, which the workbench rebinds to its own
   * pane on every param change.
   */
  hostedWorkspaceId?: string;
  hostedChatId?: string;
  /** Chat tabs only: a new chat's draft, before its first message makes it a chat. */
  newChatDraft?: boolean;
};

export type DockControlPanelOpenRequest =
  | {
      kind: 'terminal';
      attachPtyId?: string;
      terminalName?: string;
    }
  | {
      kind: 'tool';
      tool: DockPaneToolId;
    }
  | {
      kind: 'browser';
      url: string;
      /**
       * Open the tab without focusing it, for a modified click (cmd/middle) the
       * way a browser would. Agent-opened tabs are foreground: the agent is
       * about to act on the tab it just opened.
       */
      background?: boolean;
    }
  | {
      kind: 'file';
      filePath: string;
    };

export type DockControlCommandPayloads = {
  openPanel: {
    paneId?: string | null;
    /**
     * The chat this command speaks for. Supplied by agent-originated commands,
     * which know their chat from the runtime's routing headers but not which
     * pane is showing it: the renderer resolves the owning pane from this, so a
     * tool call in a background chat opens its panel in that chat's pane instead
     * of whichever one the user is currently looking at.
     */
    workspaceId?: string | null;
    chatId?: string | null;
    panel: DockControlPanelOpenRequest;
  };
  focusPanel: {
    paneId?: string | null;
    panelId: string;
  };
  closePanel: {
    paneId?: string | null;
    panelId: string;
  };
  openTerminal: {
    paneId?: string | null;
    attachPtyId?: string;
    terminalName?: string;
  };
  focusTerminal: {
    paneId?: string | null;
    panelId: string;
  };
  closeTerminal: {
    paneId?: string | null;
    panelId: string;
  };
  showTool: {
    paneId?: string | null;
    tool: DockPaneToolId;
  };
  toggleTool: {
    paneId?: string | null;
    tool: DockPaneToolId;
  };
  openBrowserUrl: {
    paneId?: string | null;
    url: string;
  };
  openFile: {
    paneId?: string | null;
    filePath: string;
  };
};

export type DockControlCommandName = keyof DockControlCommandPayloads;

export type DockControlCommandOf<TName extends DockControlCommandName = DockControlCommandName> = {
  [Name in TName]: {
    type: Name;
    commandId?: string;
  } & DockControlCommandPayloads[Name];
}[TName];

export type DockControlCommand = DockControlCommandOf;

export type DockControlCommandInput<TName extends DockControlCommandName = DockControlCommandName> =
  Omit<DockControlCommandOf<TName>, 'commandId'> & {
    commandId?: string;
  };

export type DockControlSuccessPayloads = {
  openPanel: {
    paneId: string;
    panelId?: string | null;
    kind: DockControlPanelOpenRequest['kind'];
  };
  focusPanel: {
    paneId: string;
    panelId: string;
  };
  closePanel: {
    paneId: string;
    panelId: string;
  };
  openTerminal: {
    paneId: string;
    panelId: string;
  };
  focusTerminal: {
    paneId: string;
    panelId: string;
  };
  closeTerminal: {
    paneId: string;
    panelId: string;
  };
  showTool: {
    paneId: string;
  };
  toggleTool: {
    paneId: string;
  };
  openBrowserUrl: {
    paneId: string;
  };
  openFile: {
    paneId: string;
  };
};

export type DockControlSuccessResult<TName extends DockControlCommandName = DockControlCommandName> = {
  [Name in TName]: {
    commandId: string;
    type: Name;
    ok: true;
  } & DockControlSuccessPayloads[Name];
}[TName];

export type DockControlFailureResult<TName extends DockControlCommandName = DockControlCommandName> = {
  commandId: string;
  type: TName;
  ok: false;
  paneId?: string | null;
  panelId?: string | null;
  error: string;
};

export type DockControlResultOf<TName extends DockControlCommandName = DockControlCommandName> =
  | DockControlSuccessResult<TName>
  | DockControlFailureResult<TName>;

export type DockControlResult = DockControlResultOf;

export type DockControlDockKind = 'root' | 'mini';

export type DockControlPanelKind =
  | 'chat-pane'
  | 'chat'
  | 'tool-terminal'
  | 'tool-git'
  | 'tool-browser'
  | 'tool-plan'
  | 'tool-artifacts'
  | 'tool-todos'
  | 'tool-memory'
  | 'tool-tasks'
  | 'tool-files'
  | 'tool-file'
  | 'tool-attachment'
  | 'tool-mcp-app'
  | (string & {});

export type DockObservedPanel = {
  id: string;
  kind: DockControlPanelKind;
  title?: string;
  paneId?: string | null;
  workspaceId?: string | null;
  chatId?: string | null;
  active?: boolean;
  visible?: boolean;
  params?: Record<string, unknown>;
};

export type DockObservedDock = {
  dockId: string;
  kind: DockControlDockKind;
  paneId?: string | null;
  workspaceId?: string | null;
  chatId?: string | null;
  activePanelId?: string | null;
  panels: DockObservedPanel[];
};

export type DockObservationDockRef = {
  dockId: string;
  kind: DockControlDockKind;
  paneId?: string | null;
  workspaceId?: string | null;
  chatId?: string | null;
};

export type DockObservationEventPayloads = {
  dockRegistered: {
    dock: DockObservedDock;
  };
  dockSnapshot: {
    dock: DockObservedDock;
  };
  dockDetached: DockObservationDockRef;
  panelAdded: DockObservationDockRef & {
    panel: DockObservedPanel;
    activePanelId?: string | null;
  };
  panelRemoved: DockObservationDockRef & {
    panelId: string;
    activePanelId?: string | null;
  };
  activePanelChanged: DockObservationDockRef & {
    activePanelId: string | null;
  };
  layoutChanged: DockObservationDockRef & {
    activePanelId?: string | null;
    panels?: DockObservedPanel[];
    layout?: unknown;
  };
};

export type DockObservationEventName = keyof DockObservationEventPayloads;

export type DockObservationEventOf<
  TName extends DockObservationEventName = DockObservationEventName,
> = {
  [Name in TName]: {
    type: Name;
    eventId?: string;
    observedAt?: number;
  } & DockObservationEventPayloads[Name];
}[TName];

export type DockObservationEvent = DockObservationEventOf;
