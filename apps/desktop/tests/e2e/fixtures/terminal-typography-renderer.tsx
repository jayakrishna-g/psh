import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import i18next from "i18next";
import { initReactI18next } from "react-i18next";
import { ExecuteLiveTerminal } from "../../../src/renderer/src/features/chat/components/message-bubble/execute-live-terminal";
import { BackgroundTasksPanel } from "../../../src/renderer/src/features/chat/components/background-tasks-panel";
import {
  chatStreamKey,
  useChatStreamStore,
} from "../../../src/renderer/src/features/chat/state/chat-stream-store";
import { Terminal } from "../../../src/renderer/src/ui/ai-elements/terminal";
import { MONO_FONTS } from "../../../src/renderer/src/lib/fonts";
import translations from "../../../../../packages/localization/renderer/en/chat.json";
import "../../../src/renderer/src/globals.css";
import { desktopStreamManager } from "../../../src/renderer/src/lib/desktop-stream-manager";
import { setAppearanceMode, setSpaceThemeOverride } from '../../../src/renderer/src/lib/theme/store';
import { themeFromLegacyColors } from '../../../src/renderer/src/lib/theme/legacy-migration';

const command = 'echo "=== live theme ==="; node --eval "() => 1 !== 2"';
const output =
  "\u001b[32m=== output ===\u001b[0m\n() => 1 !== 2\n--flag\n\u001b[1m=== bold ===\u001b[0m\n";
const workspaceId = "terminal_typography_workspace";
const chatId = "terminal_typography_chat";
useChatStreamStore.setState({
  backgroundTasksByChatId: {
    [chatStreamKey(workspaceId, chatId)]: [
      {
        shell_id: "bg_typography",
        command,
        output,
        running: true,
        exit_code: null,
        started_at: null,
        ended_at: null,
      },
    ],
  },
});
void i18next.use(initReactI18next).init({
  lng: "en",
  resources: { en: { chat: translations } },
  initImmediate: false,
});
const handoffs: unknown[] = [];
let handoffSucceeds = false;
Object.assign(desktopStreamManager, {
  backgroundForeground: async (target: unknown, execId: string) => {
    handoffs.push({ target, execId });
    if (!handoffSucceeds) return false;
    useChatStreamStore.setState({ foregroundExecsByChatId: {
      [chatStreamKey(workspaceId, chatId)]: [{
        exec_id: execId, tool_call_id: "exec_typography", command, output,
        running: false, exit_code: null, shell_id: "bg_typography", can_background: false,
      }],
    }});
    return true;
  },
});
let startForeground = () => {};
let updateOutput = (_value: string) => {};
Object.assign(window, {
  terminalTypography: {
    setTheme: (mode: string, surface: string | null) => {
      setAppearanceMode(mode === 'dark' ? 'dark' : 'light');
      // A main-area colour of its own: a theme made from it, as a Space's would be.
      setSpaceThemeOverride(surface ? themeFromLegacyColors('fixture', 'Fixture', { accent: '#1b4ed8', surface, darkSurface: surface }) : null);
    },
    fonts: MONO_FONTS,
    startForeground: () => startForeground(),
    updateOutput: (value: string) => {
      updateOutput(value);
      useChatStreamStore.setState(state => ({
        backgroundTasksByChatId: { ...state.backgroundTasksByChatId,
          [chatStreamKey(workspaceId, chatId)]: state.backgroundTasksByChatId[chatStreamKey(workspaceId, chatId)]
            .map(task => ({ ...task, output: value })),
        },
      }));
    },
    handoffs,
    allowHandoff: () => { handoffSucceeds = true; },
    finishBackground: () =>
      useChatStreamStore.setState((state) => ({
        backgroundTasksByChatId: {
          ...state.backgroundTasksByChatId,
          [chatStreamKey(workspaceId, chatId)]: state.backgroundTasksByChatId[
            chatStreamKey(workspaceId, chatId)
          ].map((task) => ({ ...task, running: false, exit_code: 0 })),
        },
      })),
  },
});
function Fixture() {
  const [running, setRunning] = useState(false);
  const [capturedOutput, setCapturedOutput] = useState(output);
  updateOutput = setCapturedOutput;
  startForeground = () => {
    setRunning(true);
    useChatStreamStore.setState({ foregroundExecsByChatId: {
      [chatStreamKey(workspaceId, chatId)]: [{
        exec_id: "exec-live", tool_call_id: "exec_typography", command, output: capturedOutput,
        running: true, exit_code: null, can_background: true,
      }],
    }});
  };
  return (
  <>
    <p id="prose">Terminal typography check</p>
    <section id="foreground">
      <ExecuteLiveTerminal
        workspaceId={workspaceId}
        chatId={chatId}
        id="exec_typography"
        args={JSON.stringify({ command })}
        state={running ? "running" : "completed"}
        output={capturedOutput}
      />
    </section>
    <section id="background" style={{ marginTop: 16 }}>
      <BackgroundTasksPanel
        paneId="test"
        workspaceId={workspaceId}
        chatId={chatId}
        selectedShellId="bg_typography"
      />
    </section>
    <section id="standalone" style={{ marginTop: 16 }}>
      <Terminal output={output} />
    </section>
  </>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
