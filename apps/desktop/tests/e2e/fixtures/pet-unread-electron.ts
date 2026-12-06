import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, session } from "electron";
import { DesktopPetWindowController } from "../../../src/main/app/desktop-pet-window";
import { registerDesktopPetIpc } from "../../../src/main/ipc/desktop-pet";
import { registerTrayIpc } from "../../../src/main/ipc/tray";
import type { DesktopStoreSchema } from "../../../src/main/config/store";
import type { GhostModeController } from "../../../src/main/app/ghost-mode";
import type { Orchestrator } from "../../../src/main/workspaces/orchestrator";
import type Store from "electron-store";

const root = process.env.CAIRNLY_PET_UNREAD_TEST_ROOT!;
app.setName("Cairnly Pet Unread Test");
app.setPath("userData", join(root, "profile"));
app.disableHardwareAcceleration();

async function run(): Promise<void> {
  await app.whenReady();
  session.defaultSession.webRequest.onBeforeRequest((request, respond) => {
    respond({
      cancel: !["file:", "data:", "devtools:"].includes(
        new URL(request.url).protocol,
      ),
    });
  });
  const errors: string[] = [];
  const values = new Map();
  const listeners = new Set<() => void>();
  let owner = "fixture-user";
  let main: BrowserWindow | null = null;
  const opened: { workspaceId: string; chatId: string }[] = [];
  const page = () =>
    `${pathToFileURL(join(root, "out/renderer/index.html")).href}?owner=${encodeURIComponent(owner)}`;
  process.env.ELECTRON_RENDERER_URL = page();
  const observeWindow = (win: BrowserWindow) => {
    win.webContents.on("console-message", ({ level, message }) => {
      if (level === 'error') errors.push(message);
    });
  };
  // Controlled external auth/registry only. Electron windows, preload, native
  // IPC registration, cursor persistence, and subscriptions remain real.
  const orchestrator = {
    getAuthenticatedUserId: () => owner,
    onAuthenticatedUserChanged: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    addAuxiliaryWindow: observeWindow,
    getWorkspaceManager: () => ({
      getLocalWorkspaceById: (id: string) =>
        id === "pet"
          ? { label: "Internal Pet storage", isProjectless: true }
          : null,
      getRemoteWorkspaceById: () => null,
    }),
  } as unknown as Orchestrator;
  const controller = new DesktopPetWindowController(
    {
      get: (key: string) => values.get(key),
      set: (key: string, value: unknown) => values.set(key, value),
    } as unknown as Store<DesktopStoreSchema>,
    orchestrator,
    () => main,
    (workspaceId, chatId) => opened.push({ workspaceId, chatId }),
  );
  registerDesktopPetIpc(
    controller,
    {
      getSnapshot: () => ({ status: "idle" }),
    } as unknown as GhostModeController,
    () => main,
  );
  registerTrayIpc((rows) => controller.setUnreadChats(rows), {
    getUserId: () => owner,
    getMainWindow: () => main,
    getPetWindow: () => controller.getWindow(),
    onUserChanged: (listener) =>
      orchestrator.onAuthenticatedUserChanged(listener),
  });
  const hiddenWindow = () =>
    new BrowserWindow({
      show: false,
      skipTaskbar: true,
      webPreferences: {
        preload: join(root, "out/preload/index.js"),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        additionalArguments: ["--cairnly-window-kind=main"],
      },
    });
  const read = (win: BrowserWindow, source: string) =>
    win.webContents.executeJavaScript(source, true);
  const waitFor = async (
    check: () => boolean | Promise<boolean>,
    label: string,
  ) => {
    const limit = Date.now() + 5_000;
    while (!(await check())) {
      assert.ok(Date.now() < limit, `${label}: ${errors.join("\n")}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const ready = (win: BrowserWindow) =>
    waitFor(() => read(win, "!!window.petUnread?.ready"), "renderer ready");
  const count = (value: number) =>
    waitFor(
      () =>
        controller.getActivityFromRenderer(controller.getWindow()!.webContents)
          ?.unreadCount === value,
      `native unread count ${value}`,
    );
  const switchOwner = async (next: string) => {
    owner = next;
    process.env.ELECTRON_RENDERER_URL = page();
    for (const listener of listeners) listener();
    const win = (await controller.ready())!;
    await ready(win);
    return win;
  };
  try {
    if (process.argv.includes("--verify-restart")) {
      controller.start();
      const pet = (await controller.ready())!;
      await ready(pet);
      await count(1);
      assert.deepEqual(
        controller.getActivityFromRenderer(pet.webContents)!.notifications!
          .unread,
        [
          {
            workspaceId: "pet",
            chatId: "saved-chat",
            title: "Pet saved-chat",
            reason: "completed",
            workspaceLabel: null,
          },
        ],
      );
      assert.equal(pet.isVisible(), false);
      assert.deepEqual(errors, []);
      console.log(
        JSON.stringify({
          ok: true,
          nativeChecks: 1,
          restart: true,
          electron: process.versions.electron,
          platform: process.platform,
        }),
      );
      return;
    }
    const foreign = hiddenWindow();
    observeWindow(foreign);
    main = hiddenWindow();
    observeWindow(main);
    controller.start();
    const pet = (await controller.ready())!;
    await Promise.all([
      main.loadURL(page()).then(() => ready(main!)),
      foreign.loadURL(page()).then(() => ready(foreign)),
      ready(pet),
    ]);
    assert.equal(await read(pet, "window.electronAPI.windowKind"), "pet");
    assert.equal(await read(pet, "Boolean(navigator.locks)"), true);
    await count(0);

    await read(pet, "window.petUnread.complete('chat-1', 'turn-1', 100)");
    await count(1);
    assert.deepEqual(
      controller.getActivityFromRenderer(pet.webContents)!.notifications!
        .unread,
      [
        {
          workspaceId: "pet",
          chatId: "chat-1",
          title: "Pet chat-1",
          reason: "completed",
          workspaceLabel: null,
        },
      ],
    );
    await waitFor(
      () =>
        read(
          main!,
          "window.petUnread.activities()['chat-1']?.lastCompletedId === 'turn-1'",
        ),
      "Main received Pet completion",
    );

    await read(main, "window.petUnread.read('chat-1')");
    await count(0);
    await read(
      pet,
      "window.electronAPI.updateTrayUnreadChats([{workspaceId:'pet',chatId:'chat-1',title:'Stale'}], 'fixture-user', 1)",
    );
    // An acknowledged roundtrip follows the send; inspect native state, not a
    // synthetic counter or an arbitrary sleep.
    assert.equal(
      (await read(pet, "window.electronAPI.getDesktopPetActivity()"))
        .unreadCount,
      0,
    );
    await read(
      foreign,
      "window.electronAPI.updateTrayUnreadChats([{workspaceId:'pet',chatId:'foreign',title:'Foreign'}], 'fixture-user', 999)",
    );
    await read(
      main,
      "window.electronAPI.updateTrayUnreadChats([], 'wrong-account', 999)",
    );
    assert.equal(
      (await read(pet, "window.electronAPI.getDesktopPetActivity()"))
        .unreadCount,
      0,
    );

    main.destroy();
    main = null;
    await read(pet, "window.petUnread.complete('chat-2', 'turn-2', 101)");
    await count(1);
    assert.equal(
      await read(
        pet,
        "window.electronAPI.openDesktopPetNotification({workspaceId:'pet',chatId:'chat-2'})",
      ),
      true,
    );
    assert.deepEqual(opened, [{ workspaceId: "pet", chatId: "chat-2" }]);
    await read(pet, "window.petUnread.read('chat-2')");
    await count(0);
    await read(pet, "window.petUnread.complete('saved-chat', 'turn-3', 102)");
    await count(1);
    pet.webContents.reload();
    await new Promise<void>((resolve) =>
      pet.webContents.once("did-finish-load", () => resolve()),
    );
    await ready(pet);
    await count(1);
    assert.equal(
      controller.getActivityFromRenderer(pet.webContents)!.notifications!
        .unread[0].chatId,
      "saved-chat",
    );

    const otherAccount = await switchOwner("other-fixture-user");
    await count(0);
    assert.deepEqual(
      await read(otherAccount, "window.petUnread.activities()"),
      {},
    );
    const restored = await switchOwner("fixture-user");
    await count(1);
    assert.equal(
      controller.getActivityFromRenderer(restored.webContents)!.notifications!
        .unread[0].chatId,
      "saved-chat",
    );
    assert.ok(
      BrowserWindow.getAllWindows().every((win) => !win.isVisible()),
      "test must not reveal a native window",
    );
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({
        ok: true,
        nativeChecks: 6,
        electron: process.versions.electron,
        platform: process.platform,
      }),
    );
  } finally {
    controller.dispose();
    for (const win of BrowserWindow.getAllWindows()) win.destroy();
  }
}
run().then(
  () => app.quit(),
  (error) => {
    console.error(error.stack || String(error));
    app.exit(1);
  },
);
