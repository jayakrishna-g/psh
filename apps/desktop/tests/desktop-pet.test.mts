import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  PetController,
  normalizeDesktopPet,
  patchDesktopPetPreference,
  hasWorkingChat,
  DEFAULT_DESKTOP_PET,
  type MotionContext,
} from "../src/renderer/src/features/desktop-pet/pet-model.ts";

const idle: MotionContext = {
  roaming: true,
  working: false,
  waitingForInput: false,
  reducedMotion: false,
  paused: false,
  engaged: false,
};

test("visibility and roaming patches do not reset the current walking position; explicit resets do", () => {
  const initial = normalizeDesktopPet(null);
  assert.equal(
    patchDesktopPetPreference(initial, { roaming: false }).position,
    initial.position,
  );
  assert.equal(
    patchDesktopPetPreference(initial, { enabled: false }).position,
    initial.position,
  );
  const reset = patchDesktopPetPreference(initial, {
    position: { x: 1, y: 1 },
  });
  assert.notEqual(reset.position, initial.position);
  assert.deepEqual(reset.position, initial.position);
});
function pet() {
  const model = new PetController({ x: 1, y: 1 }, 0);
  model.resize(600, 400);
  return model;
}

test("preferences normalize legacy, corrupt and out-of-range records", () => {
  for (const input of [
    undefined,
    null,
    {},
    { enabled: "true", roaming: 1, position: { x: NaN, y: Infinity } },
  ]) {
    assert.deepEqual(normalizeDesktopPet(input), DEFAULT_DESKTOP_PET);
  }
  assert.deepEqual(
    normalizeDesktopPet({
      enabled: false,
      roaming: false,
      position: { x: -4, y: 10 },
    }),
    {
      enabled: false,
      roaming: false,
      position: { x: 0, y: 1 },
      animations: true,
      displayMode: 'shortcut',
      petKey: 'cairnling',
    },
  );
});

test("drag, keyboard position, resize and tiny windows stay bounded", () => {
  const model = pet();
  model.moveTo({ x: -400, y: 9999 }, 1);
  assert.deepEqual(model.position, { x: 0, y: 312 });
  assert.deepEqual(model.savedPosition, { x: 0, y: 1 });
  model.resize(60, 50);
  assert.deepEqual(model.position, { x: 0, y: 0 });
  model.moveTo({ x: NaN, y: Infinity }, 2);
  assert.deepEqual(model.position, { x: 0, y: 0 });
  model.resize(600, 400);
  assert.deepEqual(model.position, { x: 0, y: 312 });
  model.restore({ x: 1, y: 0.5 }, 3);
  assert.deepEqual(model.position, { x: 512, y: 156 });
});

test("walking waits for quiet, progresses, lands and reverses at edges", () => {
  const model = pet();
  assert.equal(model.tick(13_999, idle), "idle");
  assert.equal(model.tick(14_000, idle), "walk");
  const start = model.position.x;
  for (let time = 14_016; time < 19_000; time += 16) model.tick(time, idle);
  assert.ok(model.position.x < start - 100);
  assert.equal(model.tick(19_000, idle), "idle");
  assert.ok(model.position.x >= 0 && model.position.x <= model.bounds.x);
  model.restore({ x: 0, y: 1 }, 20_000);
  assert.equal(model.tick(34_001, idle), "walk");
  assert.equal(model.direction, 1);
});

test("input, hover/menu focus, working, disabled roaming and reduced motion stop walking", () => {
  for (const override of [
    { roaming: false },
    { engaged: true },
    { working: true },
    { reducedMotion: true },
    { paused: true },
  ]) {
    const model = pet();
    model.tick(14_001, idle);
    const point = { ...model.position };
    const motion = model.tick(14_017, { ...idle, ...override });
    assert.notEqual(motion, "walk");
    assert.deepEqual(model.position, point);
  }
  const model = pet();
  model.tick(14_001, idle);
  model.interact(14_002);
  assert.equal(model.tick(14_003, idle), "idle");
  assert.equal(model.tick(27_999, idle), "idle");
});

test("dragging wins, task completion celebrates, reaction expires, idle naps and wakes", () => {
  const model = pet();
  model.dragging = true;
  model.react("celebrate", 100);
  assert.equal(model.tick(101, idle), "held");
  model.dragging = false;
  assert.equal(model.tick(102, idle), "idle");
  model.react("celebrate", 200);
  assert.equal(model.tick(1599, idle), "celebrate");
  assert.equal(model.tick(1600, idle), "idle");
  assert.equal(model.tick(61_000, idle), "sleep");
  model.interact(61_010);
  assert.equal(model.tick(61_011, idle), "idle");
  model.setSleeping(true, 61_020);
  assert.equal(model.tick(61_021, { ...idle, working: true }), "sleep");
  model.setSleeping(false, 61_022);
  assert.equal(model.tick(61_023, { ...idle, working: true }), "working");
});

test("dragging interrupts an active greeting instead of replaying it on release", () => {
  const model = pet();
  model.react("curious", 100);
  assert.equal(model.tick(101, idle), "curious");
  model.dragging = true;
  assert.equal(model.tick(102, idle), "held");
  model.dragging = false;
  assert.equal(model.tick(103, idle), "idle");
});

test("visibility suspension does not teleport or catch up an old walking cycle", () => {
  const model = pet();
  model.tick(14_001, idle);
  const x = model.position.x;
  model.tick(140_000, { ...idle, paused: true });
  model.interact(140_001);
  assert.equal(model.tick(140_002, idle), "idle");
  assert.equal(model.position.x, x);
});

test("working state is workspace-scoped, including id-prefix collisions", () => {
  const states = { "ws\u001fchat": true, "ws-other\u001fchat": false };
  assert.equal(hasWorkingChat(states, "ws"), true);
  assert.equal(hasWorkingChat(states, "ws-other"), false);
  assert.equal(hasWorkingChat(states, "w"), false);
  assert.equal(hasWorkingChat(states, null), false);
});

test("the detached mascot sees running chats across workspaces without changing scoped callers", () => {
  const states = { "background\u001fchat": true, "selected\u001fchat": false };
  assert.equal(hasWorkingChat(states), true);
  assert.equal(hasWorkingChat(states, "selected"), false);
  assert.equal(hasWorkingChat({ "background\u001fchat": false }), false);
});

test("waiting for input takes priority over working, greetings and idle sleep", () => {
  const model = pet();
  const waiting = { ...idle, working: true, waitingForInput: true };
  model.react("curious", 10);
  assert.equal(model.tick(11, waiting), "waiting");
  model.react("celebrate", 20);
  assert.equal(model.tick(21, waiting), "waiting");
  assert.equal(model.nextUpdateDelay(21, waiting), Infinity);
  const position = { ...model.position };
  assert.equal(model.tick(90_000, waiting), "waiting");
  assert.deepEqual(model.position, position);
  assert.equal(model.tick(90_001, { ...idle, working: true }), "working");
  assert.equal(model.tick(90_002, idle), "idle");
});

test("dragging interrupts waiting and release restores the attention pose", () => {
  const model = pet();
  const waiting = { ...idle, waitingForInput: true };
  assert.equal(model.tick(1, waiting), "waiting");
  model.dragging = true;
  assert.equal(model.tick(2, waiting), "held");
  model.dragging = false;
  assert.equal(model.tick(3, waiting), "waiting");
});

test("reduced motion and suspension keep the current task status without moving", () => {
  for (const override of [{ reducedMotion: true }, { paused: true }]) {
    const model = pet();
    const position = { ...model.position };
    assert.equal(model.tick(90_000, { ...idle, ...override, working: true }), "working");
    assert.equal(model.tick(90_001, { ...idle, ...override, working: true, waitingForInput: true }), "waiting");
    assert.deepEqual(model.position, position);
  }
});

test("movement scheduler sleeps between deadlines and only requests frames while walking", () => {
  const model = pet();
  assert.equal(model.nextUpdateDelay(0, idle), 14_000);
  model.tick(14_001, idle);
  assert.equal(model.nextUpdateDelay(14_001, idle), 0);
  model.interact(15_000);
  assert.equal(model.nextUpdateDelay(15_000, idle), 14_000);
  assert.equal(
    model.nextUpdateDelay(15_000, { ...idle, roaming: false }),
    60_000,
  );
  for (const override of [
    { engaged: true },
    { working: true },
    { paused: true },
    { reducedMotion: true },
  ]) {
    assert.equal(
      model.nextUpdateDelay(15_000, { ...idle, ...override }),
      Infinity,
    );
  }
  model.react("celebrate", 20_000);
  assert.equal(model.nextUpdateDelay(20_100, idle), 1300);
  model.setSleeping(true, 22_000);
  assert.equal(model.nextUpdateDelay(22_000, idle), Infinity);
});

test("Lottie pack is vector-only with valid parents, contiguous segments and all motion states", () => {
  const data = JSON.parse(
    readFileSync(
      new URL(
        "../src/renderer/src/features/desktop-pet/assets/cairnling.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const segments = JSON.parse(
    readFileSync(
      new URL(
        "../src/renderer/src/features/desktop-pet/assets/segments.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  assert.deepEqual(data.assets, []);
  assert.equal(data.fr, 60);
  assert.equal(data.w, 256);
  const ids = new Set(data.layers.map((layer: { ind: number }) => layer.ind));
  for (const layer of data.layers) {
    assert.ok(layer.ty === 3 || layer.ty === 4);
    if (layer.parent) assert.ok(ids.has(layer.parent));
    for (const property of Object.values(layer.ks) as { a: number; k: any }[]) {
      if (!property.a) continue;
      for (const frame of property.k)
        assert.ok(frame.h || (frame.i && frame.o));
    }
  }
  assert.deepEqual(Object.keys(segments), [
    "idle",
    "walk",
    "curious",
    "working",
    "sleep",
    "celebrate",
    "held",
    "sleep-in",
    "sleep-out",
    "working-in",
    "working-out",
    "waiting",
    "waiting-in",
    "waiting-out",
  ]);
  let end = 0;
  for (const marker of data.markers) {
    assert.equal(marker.tm, end);
    assert.deepEqual(segments[marker.cm], [marker.tm, marker.tm + marker.dr]);
    end = marker.tm + marker.dr;
  }
  assert.equal(end, data.op);
});
