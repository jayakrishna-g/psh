const assert = require("node:assert/strict");
const Module = require("node:module");
const test = require("node:test");

const listeners = new Map();
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "electron")
    return {
      app: { getPath: () => "/test/user-data" },
      dialog: {},
      ipcMain: {
        handle() {},
        on: (channel, listener) => listeners.set(channel, listener),
      },
    };
  return originalLoad.call(this, request, parent, isMain);
};
require("tsx/cjs");
const { registerDesktopPetIpc } = require("../src/main/ipc/desktop-pet.ts");
Module._load = originalLoad;

function fixture() {
  listeners.clear();
  const publications = [];
  const sender = { mainFrame: {}, isDestroyed: () => false };
  let snapshot = {
    status: "ready",
    invocation: {
      userId: "user-a",
      workspaceId: "pet",
      invocationId: "native-session",
    },
  };
  registerDesktopPetIpc(
    {
      publishStreamActivityFromRenderer: (...args) => {
        publications.push(args);
        return true;
      },
    },
    { getSnapshot: () => snapshot },
    () => null,
  );
  return {
    sender,
    publications,
    setSnapshot: (value) => {
      snapshot = value;
    },
    publish: (request, source = sender, frame = source.mainFrame) =>
      listeners.get("desktop-pet:publish-stream-activity")(
        { sender: source, senderFrame: frame },
        request,
      ),
  };
}

test("local Pet activity is validated against native invocation scope, never a renderer-provided owner", () => {
  const f = fixture();
  const request = {
    invocationId: "native-session",
    userId: "forged",
    workspaceId: "foreign",
    observedChatKeys: [],
    workingChatKeys: [],
    waiting: [],
  };
  f.publish(request);
  assert.deepEqual(f.publications, [
    [
      f.sender,
      request,
      { userId: "user-a", workspaceId: "pet", invocationId: "native-session" },
    ],
  ]);
  f.setSnapshot({ status: "loading" });
  f.publish(request);
  assert.equal(
    f.publications[1][2],
    null,
    "loading has no current native scope",
  );
});

test("embedded frames and destroyed renderers cannot publish local Pet activity", () => {
  const f = fixture();
  f.publish(null, f.sender, {});
  f.publish(null, f.sender, null);
  f.publish(null, { mainFrame: {}, isDestroyed: () => true });
  assert.equal(f.publications.length, 0);
});
