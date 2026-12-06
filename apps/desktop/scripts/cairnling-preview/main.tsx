import React, { Profiler, StrictMode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import en from "../../../../packages/localization/renderer/en/settings.json";
import zh from "../../../../packages/localization/renderer/zh-CN/settings.json";
import enChat from "../../../../packages/localization/renderer/en/chat.json";
import zhChat from "../../../../packages/localization/renderer/zh-CN/chat.json";
import enCommon from "../../../../packages/localization/renderer/en/common.json";
import zhCommon from "../../../../packages/localization/renderer/zh-CN/common.json";
import PetSurface from "../../src/renderer/src/features/desktop-pet/PetSurface";
import { PetArt } from "../../src/renderer/src/features/desktop-pet/PetArt";
import { DesktopPetSettingsPanel } from "../../src/renderer/src/features/desktop-pet/DesktopPetSettings";
import { PetShortcutSettings } from "../../src/renderer/src/features/settings/components/PetShortcutSettings";
import { DEFAULT_GHOST_MODE_SHORTCUT } from "../../src/shared/ghost-mode-types";
import { usePetEnvironment } from "../../src/renderer/src/features/desktop-pet/use-pet-environment";
import { initTheme } from "../../src/renderer/src/lib/themes";
import { setAppearanceMode } from "../../src/renderer/src/lib/theme/store";
import "../../src/renderer/src/globals.css";
import {
  normalizeDesktopPet,
  patchDesktopPetPreference,
  type PetMotion,
} from "../../src/renderer/src/features/desktop-pet/pet-model";
import "./preview.css";
import type { PetDragPhase, PetMenuAction, PetMenuRequest, PetPanel } from "../../src/shared/desktop-pet-types";
import { mergePetStreamActivity } from '../../src/shared/pet-activity';
import { useUnreadChatsStore, countUnreadChatActivities, installUnreadActivityStorageSync } from '../../src/renderer/src/state/unread-chats-store';
import { notificationBus } from '../../src/renderer/src/features/notifications/notification-bus';
import { registerActivityStoreConsumer } from '../../src/renderer/src/features/notifications/consumers/activity-store-consumer';
import { registerUnreadCursorPublisher } from '../../src/renderer/src/features/notifications/consumers/unread-cursor-publisher';
import { usePetChatVisibility } from '../../src/renderer/src/features/desktop-pet/use-pet-chat-visibility';

// Real notification consumer/storage, isolated from Runtime and native delivery.
function UnreadActivityFixture() {
  const activities = useUnreadChatsStore((state) => state.activities);
  const scopeReady = useUnreadChatsStore((state) => state.scopeReady);
  const [ready, setReady] = useState(false);
  const [publications, setPublications] = useState<unknown[]>([]);
  const [chatVisible, setChatVisible] = useState(false);
  usePetChatVisibility('pet', 'chat-1', chatVisible);
  useEffect(() => {
    const consumer = registerActivityStoreConsumer(notificationBus);
    const disposeSync = installUnreadActivityStorageSync(window);
    let disposePublisher = () => {};
    const setUser = (userId: string | null) => {
      disposePublisher();
      disposePublisher = userId ? registerUnreadCursorPublisher(userId, (chats, owner, revision) =>
        setPublications((previous) => [...previous, { chats, userId: owner, revision }])) : () => {};
      return useUnreadChatsStore.getState().setUserId(userId);
    };
    void setUser('fixture-user');
    (window as any).unreadPreview = {
      complete: (chatId: string, id: string, occurredAt: number) => notificationBus.publish({
        type: 'turn.completed', workspaceId: 'pet', chatId, id, occurredAt, chatTitle: `Pet ${chatId}`,
      }),
      read: (chatId: string) => useUnreadChatsStore.getState().markRead(chatId, 'pet'),
      setUser,
      record: (chatId: string, id: string, occurredAt: number, read = false) =>
        useUnreadChatsStore.getState().recordCompletion({
          type: 'turn.completed', workspaceId: 'pet', chatId, id, occurredAt, chatTitle: `Pet ${chatId}`,
        }, read),
    };
    setReady(true);
    return () => { disposePublisher(); disposeSync(); consumer.unsubscribe(); delete (window as any).unreadPreview; };
  }, []);
  return <main>
    <button onClick={() => setChatVisible(true)}>Show Pet chat</button>
    <button onClick={() => setChatVisible(false)}>Hide Pet chat</button>
    <output data-testid="unread-ready">{String(ready && scopeReady)}</output>
    <output data-testid="unread-count">{countUnreadChatActivities(activities)}</output>
    <output data-testid="unread-activities">{JSON.stringify(activities)}</output>
    <output data-testid="unread-publications">{JSON.stringify(publications)}</output>
  </main>;
}

// Exercise the real surface against the native-window boundary, without Electron.
function FloatingPetFixture() {
  const [preference, setPreference] = useState(() => normalizeDesktopPet(null));
  const [position, setPosition] = useState({ x: 500, y: 400 });
  const currentPosition = useRef(position);
  // Stands in for main's OS cursor: the page's pointer, read before the Pet's
  // own handlers run.
  const cursor = useRef({ x: 0, y: 0 });
  const dragStart = useRef<{ cursor: { x: number; y: number }; window: { x: number; y: number } } | null>(null);
  useEffect(() => {
    const track = (event: PointerEvent) => { cursor.current = { x: event.screenX, y: event.screenY }; };
    window.addEventListener('pointerdown', track, true);
    window.addEventListener('pointermove', track, true);
    return () => {
      window.removeEventListener('pointerdown', track, true);
      window.removeEventListener('pointermove', track, true);
    };
  }, []);
  const [menu, setMenu] = useState<PetMenuRequest | null>(null);
  const [ghostInvocations, setGhostInvocations] = useState(0);
  const [unread, setUnread] = useState(0);
  const [workingTaskCount, setWorkingTaskCount] = useState(0);
  const [activityKnown, setActivityKnown] = useState(true);
  const [localInput, setLocalInput] = useState(false);
  const [panel, setPanel] = useState<PetPanel>(null);
  const [submitFails, setSubmitFails] = useState(false);
  const [delaySubmit, setDelaySubmit] = useState(false);
  const pendingSubmit = useRef<((accepted: boolean) => void) | null>(null);
  const [submittedText, setSubmittedText] = useState('');
  const [submittedFiles, setSubmittedFiles] = useState('');
  const [openedTask, setOpenedTask] = useState('');
  const menuResult = useRef<(action: PetMenuAction | null) => void>();
  const panelListeners = useRef(new Set<(panel: PetPanel) => void>());
  const conversationCommits = useRef(0);
  const conversationCounter = useRef<HTMLOutputElement>(null);
  const recordConversationCommit = useCallback(() => {
    conversationCommits.current++;
    if (conversationCounter.current) conversationCounter.current.textContent = String(conversationCommits.current);
  }, []);
  const renderConversation = useCallback(() => <Profiler id="pet-conversation" onRender={recordConversationCommit}>
    <textarea aria-label="Conversation draft" defaultValue="" />
  </Profiler>, [recordConversationCommit]);
  const projected = useMemo(() => mergePetStreamActivity({ working: workingTaskCount > 0, completedTurn: 0,
    workingChatKeys: Array.from({ length: workingTaskCount }, (_, i) => `w\u001f${i}`),
    notifications: { unread: unread ? [{ workspaceId: 'w', chatId: 'done', title: 'Ship the tray update', workspaceLabel: null, reason: 'completed', completedAt: 1789963200000 }] : [],
      waiting: unread ? [{ workspaceId: 'w', chatId: 'input', title: 'Verify the runtime', workspaceLabel: 'Runtime hardening', reason: 'approval', detail: 'Permission to run the smoke tests' }] : [] },
  }, localInput ? {
    observedChatKeys: ['pet\u001fpet-input'], workingChatKeys: ['pet\u001fpet-input'],
    waiting: [{ workspaceId: 'pet', chatId: 'pet-input', title: 'Choose a folder for Pet', workspaceLabel: null, reason: 'input' }],
  } : null), [workingTaskCount, unread, localInput]);
  const floatingWindow = useMemo(() => ({
    setPanel: async (value: PetPanel) => { setPanel(value); panelListeners.current.forEach((listener) => listener(value)); return true; },
    onPanel: (listener: (panel: PetPanel) => void) => { panelListeners.current.add(listener); return () => { panelListeners.current.delete(listener); }; },
    drag: (phase: PetDragPhase) => {
      const move = (next: { x: number; y: number }) => { currentPosition.current = next; setPosition(next); };
      if (phase === 'start') {
        dragStart.current = { cursor: cursor.current, window: currentPosition.current };
        return;
      }
      const start = dragStart.current;
      if (!start) return;
      if (phase === 'move') {
        move({ x: start.window.x + cursor.current.x - start.cursor.x, y: start.window.y + cursor.current.y - start.cursor.y });
        return;
      }
      if (phase === 'cancel') move(start.window);
      dragStart.current = null;
    },
    moveBy: (step: { x: number; y: number }) => {
      currentPosition.current = { x: currentPosition.current.x + step.x, y: currentPosition.current.y + step.y };
      setPosition(currentPosition.current);
    },
    resetPosition: () => {
      currentPosition.current = { x: 500, y: 400 };
      setPosition(currentPosition.current);
    },
    showMenu: (request: PetMenuRequest) => {
      setMenu(request);
      return new Promise<PetMenuAction | null>((resolve) => { menuResult.current = resolve; });
    },
  }), []);
  return <main>
    <div style={{ position: 'relative', width: panel === 'conversation' ? 760 : panel === 'chat' ? 520 : panel === 'notifications' ? 420 : panel === 'app-shot' ? 720 : 180, height: panel === 'conversation' ? (preference.enabled ? 676 : 500) : panel === 'chat' ? 376 : panel === 'notifications' ? 520 : panel === 'app-shot' ? 640 : 176 }}>
      <PetSurface
        preference={preference}
        mascotVisible={preference.enabled}
        onChange={(patch) => setPreference((current) => patchDesktopPetPreference(current, patch))}
        floatingWindow={floatingWindow}
        onOpenGhost={() => { setGhostInvocations((count) => count + 1); void floatingWindow.setPanel('conversation'); }}
        renderConversation={renderConversation}
        unreadCount={localInput ? projected.unreadCount ?? 0 : unread}
        working={projected.working}
        workingTaskCount={workingTaskCount}
        activityKnown={activityKnown}
        notifications={projected.notifications}
        onOpenNotification={async (row) => { setOpenedTask(row.chatId); await floatingWindow.setPanel(null); return true; }}
        onSubmitPrompt={async (text, files) => {
          if (delaySubmit) {
            await floatingWindow.setPanel('conversation');
            return new Promise<boolean>((resolve) => { pendingSubmit.current = resolve; });
          }
          if (submitFails) return false;
          setSubmittedFiles(files.map((file) => file.name).join(', '));
          setSubmittedText(text); setGhostInvocations((value) => value + 1); await floatingWindow.setPanel('conversation'); return true;
        }}
      />
    </div>
    <output data-testid="window-position">{JSON.stringify(position)}</output>
    <output data-testid="native-menu">{JSON.stringify(menu)}</output>
    <output data-testid="ghost-invocations">{ghostInvocations}</output>
    <output data-testid="submitted-text">{submittedText}</output>
    <output data-testid="submitted-files">{submittedFiles}</output>
    <output data-testid="opened-task">{openedTask}</output>
    <output ref={conversationCounter} data-testid="conversation-commits">0</output>
    <button onClick={() => setSubmitFails((value) => !value)}>Toggle submit failure</button>
    <button onClick={() => setDelaySubmit((value) => !value)}>Delay submit</button>
    <button onClick={() => { void floatingWindow.setPanel(null); pendingSubmit.current?.(false); }}>Dismiss pending chat</button>
    <button onClick={() => setUnread(123)}>Set unread to 123</button>
    <button onClick={() => setUnread(0)}>Set unread to 0</button>
    <button onClick={() => setWorkingTaskCount((count) => count + 1)}>Start Pet task</button>
    <button onClick={() => setWorkingTaskCount((count) => Math.max(0, count - 1))}>Finish Pet task</button>
    <button onClick={() => setWorkingTaskCount(120)}>Set running to 120</button>
    <button onClick={() => setActivityKnown((value) => !value)}>Toggle Runtime availability</button>
    <button onClick={() => setLocalInput(true)}>Set Pet input request</button>
    <button onClick={() => setLocalInput(false)}>Resolve Pet input request</button>
    <button onClick={() => setPreference((current) => ({ ...current, enabled: !current.enabled }))}>Toggle mascot</button>
    <button onClick={() => { void floatingWindow.setPanel('conversation'); }}>Invoke Pet shortcut</button>
    <button onClick={() => menuResult.current?.('hide')}>Native hide</button>
  </main>;
}

void i18n.use(initReactI18next).init({
  lng: "en",
  fallbackLng: "en",
  resources: { en: { settings: en, chat: enChat, common: enCommon }, "zh-CN": { settings: zh, chat: zhChat, common: zhCommon } },
  interpolation: { escapeValue: false },
});
const states: PetMotion[] = [
  "idle",
  "walk",
  "curious",
  "working",
  "waiting",
  "sleep",
  "celebrate",
  "held",
];
const storageKey = "cairnling:isolated-preview:v1";
function Playground() {
  const [preference, setPreference] = useState(() => {
    try {
      return normalizeDesktopPet(
        JSON.parse(localStorage.getItem(storageKey) ?? "null"),
      );
    } catch {
      return normalizeDesktopPet(null);
    }
  });
  const [workingTaskCount, setWorkingTaskCount] = useState(0);
  const working = workingTaskCount > 0;
  const [waitingForInput, setWaitingForInput] = useState(false);
  const [completedTurn, setCompletedTurn] = useState(0);
  const [dark, setDark] = useState(false);
  const [frozen, setFrozen] = useState(false);
  const [ghostInvocations, setGhostInvocations] = useState(0);
  const environment = usePetEnvironment();
  useEffect(() => {
    setAppearanceMode(dark ? "dark" : "light");
  }, [dark]);
  useEffect(() => {
    localStorage.setItem(storageKey, JSON.stringify(preference));
  }, [preference]);
  return (
    <main className={`playground ${dark ? "dark" : ""}`}>
      <header>
        <div>
          <span className="eyebrow">CAIRNLY DESKTOP / COMPANION 01</span>
          <h1>
            A little company
            <br />
            for big ideas.
          </h1>
          <p>Meet Cairnling. Small paws. A curious mind. Always on your side.</p>
        </div>
        <div className="hero-pet">
          <PetArt
            motion="curious"
            paused={frozen || environment.paused}
            reducedMotion={environment.reducedMotion}
          />
        </div>
      </header>
      <div className="section-label">
        <h2>The motion family</h2>
        <button onClick={() => setFrozen(!frozen)}>
          {frozen ? "Play loops" : "Pause loops"}
        </button>
      </div>
      <section className="motion-grid">
        {states.map((state) => (
          <article key={state}>
            <div className="motion-art">
              <PetArt
                motion={state}
                paused={frozen || environment.paused}
                reducedMotion={environment.reducedMotion}
              />
            </div>
            <span>{state}</span>
          </article>
        ))}
      </section>
      <div className="section-label">
        <h2>Try your companion</h2>
        <span>Actual app component · local preview only</span>
      </div>
      <section className="demo" data-testid="demo">
        <aside>
          <b>cairnly</b>
          <span>＋ New task</span>
          <span>⌕ Search</span>
          <hr />
          <small>YOUR WORKSPACE</small>
          <span>◻ Desktop app</span>
          <span className="selected">A little companion</span>
          <span>Launch checklist</span>
        </aside>
        <div className="canvas">
          <div className="canvas-title">
            A little companion <span>⌘ K</span>
          </div>
          <div className="chat">
            <span className="eyebrow">READY WHEN YOU ARE</span>
            <h3>What shall we make today?</h3>
            <p>
              Drag Cairnling somewhere comfy. Use New chat to say hello,
              <br />
              or leave it alone for a moment and watch it explore.
            </p>
          </div>
          <div className="composer">
            <textarea
              placeholder="Give Cairnling a task…"
              aria-label="Preview task input"
            />
            <span>
              Local workspace <i>↑</i>
            </span>
          </div>
          {preference.enabled && (
            <PetSurface
              preference={preference}
              onChange={(patch) =>
                setPreference((current) =>
                  patchDesktopPetPreference(current, patch),
                )
              }
              working={working}
              workingTaskCount={workingTaskCount}
              notifications={{ unread: [], waiting: waitingForInput ? [{ workspaceId: 'preview', chatId: 'task',
                title: 'Approve the next step', reason: 'approval' }] : [] }}
              completedTurn={completedTurn}
              onOpenGhost={() => setGhostInvocations((count) => count + 1)}
            />
          )}
        </div>
      </section>
      <div className="controls">
        <output data-testid="ghost-invocations">{ghostInvocations}</output>
        <button data-action="working" onClick={() => setWorkingTaskCount(working ? 0 : 1)}>
          {working ? "Stop task" : "Start task"}
        </button>
        <button data-action="add-task" onClick={() => setWorkingTaskCount((count) => count + 1)}>
          Add task
        </button>
        <button data-action="waiting" onClick={() => setWaitingForInput(!waitingForInput)}>
          {waitingForInput ? "Resolve input" : "Request input"}
        </button>
        <button
          data-action="complete"
          onClick={() => {
            setWorkingTaskCount((count) => Math.max(0, count - 1));
            setWaitingForInput(false);
            setCompletedTurn((value) => value + 1);
          }}
        >
          Complete task ↗
        </button>
        <button
          data-action="visibility"
          onClick={() =>
            setPreference((current) => ({
              ...current,
              enabled: !current.enabled,
            }))
          }
        >
          {preference.enabled ? "Hide pet" : "Show pet"}
        </button>
        <button
          data-action="reset"
          onClick={() => setPreference(normalizeDesktopPet(null))}
        >
          Reset position
        </button>
        <button data-action="theme" onClick={() => setDark(!dark)}>
          {dark ? "Light canvas" : "Dark canvas"}
        </button>
        <button
          data-action="language"
          onClick={() =>
            void i18n.changeLanguage(i18n.language === "en" ? "zh-CN" : "en")
          }
        >
          EN / 中文
        </button>
      </div>
      <section
        className="settings-preview rounded-xl border bg-background p-6 text-foreground"
        aria-label="Production pet settings"
      >
        <DesktopPetSettingsPanel
          preference={preference}
          shortcutControl={<PetShortcutSettings />}
          onChange={(patch) =>
            setPreference((current) =>
              patchDesktopPetPreference(current, patch),
            )
          }
        />
      </section>
      <footer>
        <span>8 vector loops · 60 fps · Lottie + SVG</span>
        <span>
          Keyboard friendly. Reduced-motion aware. No runtime or account
          required.
        </span>
      </footer>
    </main>
  );
}
// Preview-only IPC boundary; tests can supply errors/conflicts before startup.
if (!window.electronAPI) {
  window.electronAPI = {
    getGhostModeShortcut: async () => ({ accelerator: DEFAULT_GHOST_MODE_SHORTCUT, registered: true, error: null }),
    setGhostModeShortcut: async (accelerator: string) => ({ accelerator, registered: true, error: null }),
  } as typeof window.electronAPI;
}
const settingsQueryClient = new QueryClient();
// Match the production renderer's single semantic-token writer for every
// fixture route, including the floating Pet and unread-only entrypoints.
initTheme();
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={settingsQueryClient}>
      {new URLSearchParams(location.search).has('unread') ? <UnreadActivityFixture />
        : new URLSearchParams(location.search).has('floating') ? <FloatingPetFixture /> : <Playground />}
    </QueryClientProvider>
  </StrictMode>,
);
