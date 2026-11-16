import assert from "node:assert/strict";
import test from "node:test";
import {
  projectRuntimeTaskActivity,
  RuntimeActivityReader,
} from "../src/main/app/runtime-task-activity.ts";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const empty = { active: false, running_chats: [], waiting_for_input_chats: [] };
function fixture(t: test.TestContext) {
  let user = "user-a";
  let urls = ["local"];
  let stopped = false;
  const listeners = new Set<() => void>();
  const requests: string[] = [];
  const responses = new Map<string, unknown>([["local", empty]]);
  const reader = new RuntimeActivityReader({
    getUserId: () => user,
    getRuntimeUrls: () => urls,
    isStopped: () => stopped,
    onUserChanged: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    fetchActivity: async (url) => {
      requests.push(url);
      return await responses.get(url);
    },
  });
  t.after(() => reader.dispose());
  return {
    reader,
    responses,
    requests,
    listeners,
    stop: () => {
      stopped = true;
    },
    setUrls: (next: string[]) => {
      urls = next;
    },
    setUser: (next: string) => {
      user = next;
      listeners.forEach((listener) => listener());
    },
  };
}

test("the existing native poll can share one authenticated Runtime observation across its consumers", async (t) => {
  const f = fixture(t);
  f.setUrls(["local", "remote"]);
  f.responses.set("remote", {
    ...empty,
    active: true,
    running_chats: [
      { workspace_id: "remote-workspace", chat_id: "chat", title: "Running" },
    ],
  });
  assert.deepEqual(await f.reader.read(), {
    userId: "user-a",
    active: true,
    tasks: {
      running: [
        { workspaceId: "remote-workspace", chatId: "chat", title: "Running" },
      ],
      waitingForInput: [],
    },
  });
  assert.deepEqual(
    f.requests,
    ["local", "remote"],
    "each existing connection is queried once",
  );
  f.responses.set("local", null);
  assert.deepEqual(await f.reader.read(), {
    userId: "user-a",
    active: true,
    tasks: null,
  });
  f.responses.set("remote", null);
  assert.deepEqual(await f.reader.read(), {
    userId: "user-a",
    active: null,
    tasks: null,
  });
});

test("a delayed Runtime response is discarded even when the account switches away and back", async (t) => {
  const f = fixture(t);
  let resolve!: (value: unknown) => void;
  f.responses.set(
    "local",
    new Promise((done) => {
      resolve = done;
    }),
  );
  const result = f.reader.read();
  await flush();
  assert.deepEqual(f.requests, ["local"]);
  f.setUser("user-b");
  f.setUser("user-a");
  resolve(empty);
  assert.equal(await result, null);
});

test("connection changes, shutdown and disposal reject late Runtime activity", async (t) => {
  const f = fixture(t);
  let resolve!: (value: unknown) => void;
  f.responses.set(
    "local",
    new Promise((done) => {
      resolve = done;
    }),
  );
  const oldConnection = f.reader.read();
  await flush();
  f.setUrls(["replacement"]);
  resolve(empty);
  assert.equal(await oldConnection, null);
  f.setUrls([]);
  assert.deepEqual(await f.reader.read(), {
    userId: "user-a",
    active: false,
    tasks: { running: [], waitingForInput: [] },
  });
  f.stop();
  assert.equal(await f.reader.read(), null);
  f.reader.dispose();
  assert.equal(f.listeners.size, 0);
});

test("a later poll wins over an older in-flight read and disposal cancels remaining ownership", async (t) => {
  const f = fixture(t);
  let resolve!: (value: unknown) => void;
  f.responses.set(
    "local",
    new Promise((done) => {
      resolve = done;
    }),
  );
  const old = f.reader.read();
  await flush();
  f.responses.set("local", empty);
  assert.ok(await f.reader.read());
  resolve(empty);
  assert.equal(await old, null);
  f.responses.set(
    "local",
    new Promise((done) => {
      resolve = done;
    }),
  );
  const closing = f.reader.read();
  await flush();
  f.reader.dispose();
  resolve(empty);
  assert.equal(await closing, null);
  const calls = f.requests.length;
  assert.equal(await f.reader.read(), null);
  assert.equal(f.requests.length, calls);
});

test("Runtime task projection deduplicates by workspace and chat, not by title or chat ID alone", () => {
  const chat = (workspace_id: string, chat_id: string) => ({
    workspace_id,
    chat_id,
    title: "Same title",
  });
  const result = projectRuntimeTaskActivity([
    {
      running_chats: [chat("local", "one"), chat("local", "one")],
      waiting_for_input_chats: [chat("local", "input")],
    },
    {
      running_chats: [chat("remote", "one")],
      waiting_for_input_chats: [chat("local", "input")],
    },
  ]);
  assert.deepEqual(result, {
    running: [
      { workspaceId: "local", chatId: "one", title: "Same title" },
      { workspaceId: "remote", chatId: "one", title: "Same title" },
    ],
    waitingForInput: [
      { workspaceId: "local", chatId: "input", title: "Same title" },
    ],
  });
});

test("unreachable or malformed Runtime task activity is unknown, never an empty count", () => {
  const empty = { running_chats: [], waiting_for_input_chats: [] };
  for (const invalid of [
    null,
    {},
    { ...empty, running_chats: null },
    { ...empty, waiting_for_input_chats: [{}] },
    { ...empty, running_chats: [{ chat_id: "one", workspace_id: 5 }] },
    {
      ...empty,
      running_chats: Array.from({ length: 501 }, () => ({
        chat_id: "one",
        workspace_id: "w",
      })),
    },
  ])
    assert.equal(projectRuntimeTaskActivity([empty, invalid]), null);
  assert.deepEqual(projectRuntimeTaskActivity([empty]), {
    running: [],
    waitingForInput: [],
  });
  assert.deepEqual(projectRuntimeTaskActivity([]), {
    running: [],
    waitingForInput: [],
  });
});
