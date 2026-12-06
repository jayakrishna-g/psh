import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  DockviewReact,
  type DockviewApi,
  type DockviewReadyEvent,
  type IDockviewPanelProps,
} from "dockview";
import {
  getChatSidePanelState,
  patchChatSidePanelState,
} from "./conversation-pane-state-store";
import { getMiniDockApi, setMiniDockHost } from "./dock-actions";
import { sidePanelShare } from "./side-panel-share";
import { sidePanelStartsOpen } from "./side-panel-start";
import { setWorkspaceFullScreen } from "./workbench-chat-tabs";

type LayoutContent = {
  chat: ReactNode;
  tools: ReactNode;
  /**
   * The side panel is full screen, so the conversation lives in the
   * workbench's own chat tab instead of the (covered) chat column. Exactly
   * one of the two renders it at any time — the hand-off remounts the chat
   * once rather than running two copies against the same pane.
   */
  chatInWorkbench: boolean;
};

const Content = createContext<LayoutContent>({
  chat: null,
  tools: null,
  chatInWorkbench: false,
});
export const SidePanelContext = createContext<IDockviewPanelProps | null>(null);

/** True while the side panel is full screen and the chat belongs in its tab. */
export function useChatInWorkbench(): boolean {
  return useContext(Content).chatInWorkbench;
}

/** The conversation, for the workbench's chat tab; null while it's in the chat column. */
export function useWorkbenchPaneChat(): ReactNode {
  const { chat, chatInWorkbench } = useContext(Content);
  return chatInWorkbench ? chat : null;
}

function Chat() {
  const { chat, chatInWorkbench } = useContext(Content);
  return (
    <div className="h-full min-h-0" data-conversation-chat>
      {chatInWorkbench ? null : chat}
    </div>
  );
}
function Tools(props: IDockviewPanelProps) {
  return (
    <SidePanelContext.Provider value={props}>
      {useContext(Content).tools}
    </SidePanelContext.Provider>
  );
}
const COMPONENTS = { chat: Chat, tools: Tools };
const THEME = { name: "cairnly-conversation", className: "" };

/** Only chat and one tools container belong in this grid. All tool splits are nested. */
export function ConversationDockLayout({
  paneId,
  workspaceId,
  chatId,
  chat,
  tools,
}: {
  paneId: string;
  workspaceId: string;
  chatId: string;
  chat: ReactNode;
  tools: ReactNode;
}) {
  const apiRef = useRef<DockviewApi | null>(null);
  const elementRef = useRef<HTMLDivElement | null>(null);
  const cleanupRef = useRef<Array<{ dispose(): void }>>([]);
  const [chatInWorkbench, setChatInWorkbench] = useState(false);
  const content = useMemo(
    () => ({ chat, tools, chatInWorkbench }),
    [chat, tools, chatInWorkbench],
  );
  const onReady = useCallback(
    ({ api }: DockviewReadyEvent) => {
      apiRef.current = api;
      const stored = getChatSidePanelState(workspaceId, chatId);
      const conversation = api.addPanel({
        id: "chat",
        component: "chat",
        renderer: "always",
        minimumWidth: 260,
      });
      const side = api.addPanel({
        id: "side-panel",
        component: "tools",
        renderer: "always",
        minimumWidth: 280,
        position: { referencePanel: conversation, direction: "right" },
      });
      conversation.group.header.hidden = true;
      side.group.header.hidden = true;
      side.group.api.setSize({
        width: api.width * sidePanelShare(stored?.sidePanelWidth),
      });
      side.group.api.setVisible(sidePanelStartsOpen(chatId, stored));
      setMiniDockHost(paneId, {
        isVisible: () => side.group.api.isVisible,
        setVisible: (next) => {
          if (!next && side.group.api.isMaximized())
            side.group.api.exitMaximized();
          // Nested native surfaces also need a visibility event when the shell collapses.
          for (const group of getMiniDockApi(paneId)?.groups ?? []) {
            if (group.api.isVisible !== next) group.api.setVisible(next);
          }
          if (side.group.api.isVisible !== next)
            side.group.api.setVisible(next);
          patchChatSidePanelState(workspaceId, chatId, {
            toolsCollapsed: !next,
          });
        },
        isMaximized: () => side.group.api.isMaximized(),
        toggleMaximized: () => {
          if (side.group.api.isMaximized()) side.group.api.exitMaximized();
          else side.group.api.maximize();
        },
      });
      cleanupRef.current = [
        api.onDidLayoutChange(() => {
          if (
            side.group.api.isVisible &&
            !side.group.api.isMaximized() &&
            api.width > 0
          ) {
            patchChatSidePanelState(workspaceId, chatId, {
              sidePanelWidth: side.api.width / api.width,
            });
          }
        }),
        api.onWillDrop((event) => event.preventDefault()),
        api.onWillShowOverlay((event) => event.preventDefault()),
        api.onDidMaximizedGroupChange(() => {
          const maximized = side.group.api.isMaximized();
          setChatInWorkbench(maximized);
          // Full screen belongs to the workspace: record the reader's choice
          // so its other chats open into it. Unmounting (the pane moving to
          // another workspace) disposes this listener first and leaves the
          // workspace's full screen as it was.
          setWorkspaceFullScreen(workspaceId, maximized);
        }),
      ];
    },
    [paneId, workspaceId, chatId],
  );
  useEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    const observer = new ResizeObserver(() =>
      apiRef.current?.layout(element.clientWidth, element.clientHeight),
    );
    observer.observe(element);
    return () => {
      observer.disconnect();
      cleanupRef.current.forEach((item) => item.dispose());
      setMiniDockHost(paneId, null);
      apiRef.current = null;
    };
  }, [paneId]);
  return (
    <Content.Provider value={content}>
      <div
        ref={elementRef}
        className="cairnly-conversation-layout h-full min-h-0"
        data-conversation-layout
      >
        <DockviewReact
          theme={THEME}
          components={COMPONENTS}
          disableDnd
          disableFloatingGroups
          onReady={onReady}
        />
      </div>
    </Content.Provider>
  );
}
