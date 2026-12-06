import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { petAnimationSegments } from "../src/renderer/src/features/desktop-pet/pet-animation.ts";

const asset = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(
        `../src/renderer/src/features/desktop-pet/assets/${name}.json`,
        import.meta.url,
      ),
      "utf8",
    ),
  );
const segments = asset("segments");
const animation = asset("cairnling");
const layer = (name: string) => {
  const result = animation.layers.find((item: any) => item.nm === name);
  assert.ok(result, `Missing drawable ${name}`);
  return result;
};
function valueAt(property: any, frame: number) {
  if (!property.a) return property.k;
  return property.k.findLast((key: any) => key.t <= frame).s;
}
const opacity = (name: string, pose: string) =>
  Number(valueAt(layer(name).ks.o, segments[pose][0]));

test("typing gaze targets only the eye fills, preserving the rig's blinking transforms", () => {
  const targets = animation.layers.flatMap((item: any) =>
    (item.shapes ?? []).filter((shape: any) => shape.cl === "cairnling-eye-gaze").map(() => item.nm),
  );
  assert.deepEqual(new Set(targets), new Set(["left-eye-oval", "right-eye-oval"]));
  assert.equal(targets.length, 2);
  for (const name of ["left-eye", "right-eye"]) {
    assert.equal(layer(name).ks.s.a, 1, "Blinking remains on the parent rig layer");
    assert.equal(layer(name).cl, undefined, "Gaze must not override a Lottie rig transform");
  }
});

test("sleep and working enter once, loop, and put away their pose on exit", () => {
  assert.deepEqual(petAnimationSegments("idle", "sleep"), [
    segments["sleep-in"],
    segments.sleep,
  ]);
  assert.deepEqual(petAnimationSegments("sleep", "working"), [
    segments["sleep-out"],
    segments["working-in"],
    segments.working,
  ]);
  assert.deepEqual(petAnimationSegments("working", "idle"), [
    segments["working-out"],
    segments.idle,
  ]);
  assert.deepEqual(petAnimationSegments("working", "working"), [
    segments.working,
  ]);
});

test("initial, interrupted and dragging poses are immediate, with no stale transition queue", () => {
  assert.deepEqual(petAnimationSegments(null, "sleep"), [segments.sleep]);
  assert.deepEqual(petAnimationSegments("working", "held"), [segments.held]);
  assert.deepEqual(petAnimationSegments("held", "sleep"), [segments.sleep]);
  assert.deepEqual(petAnimationSegments("idle", "walk"), [segments.walk]);
});

test("waiting puts away the laptop and raises a paw with a question bubble", () => {
  assert.ok(segments.waiting, "The input-required state needs its own pose");
  assert.deepEqual(petAnimationSegments("working", "waiting"), [
    segments["working-out"], segments["waiting-in"], segments.waiting,
  ]);
  assert.deepEqual(petAnimationSegments("waiting", "working"), [
    segments["waiting-out"], segments["working-in"], segments.working,
  ]);
  assert.deepEqual(petAnimationSegments("waiting", "held"), [segments.held]);
  for (const name of ["waiting-bubble", "waiting-question", "waiting-paw-mint"]) {
    assert.equal(opacity(name, "waiting"), 100);
    for (const pose of ["idle", "working", "sleep", "held"]) assert.equal(opacity(name, pose), 0);
  }
  assert.equal(opacity("desk-lid", "waiting"), 0);
  assert.equal(opacity("right-paw-mint", "waiting"), 0);
});

test("working has cycling activity dots, absent from waiting and idle", () => {
  for (let index = 1; index <= 3; index++) {
    const dot = layer(`work-dot-${index}`);
    const values = dot.ks.o.k.filter((key: any) => key.t >= segments.working[0] && key.t < segments.working[1]);
    assert.ok(new Set(values.map((key: any) => key.s[0])).size > 1, "The work indicator must advance during typing");
    for (const pose of ["idle", "sleep", "held"]) assert.equal(opacity(dot.nm, pose), 0);
  }
});

test("sleep uses a separate belly, resting head and paws instead of a flattened standing body", () => {
  for (const name of [
    "nap-belly",
    "nap-head-mint",
    "nap-left-paw",
    "nap-right-paw",
  ]) {
    assert.equal(opacity(name, "sleep"), 100);
    assert.equal(opacity(name, "idle"), 0);
    assert.equal(opacity(name, "working"), 0);
  }
  for (const name of [
    "body-mint",
    "left-eye-oval",
    "left-paw-mint",
    "tail-mint",
  ]) {
    assert.equal(
      opacity(name, "sleep"),
      0,
      `${name} must not show through the sleeping pose`,
    );
  }
  const breathing = layer("nap-body").ks.s.k.filter(
    (key: any) => key.t >= segments.sleep[0] && key.t < segments.sleep[1],
  );
  assert.ok(breathing.length >= 3);
  assert.ok(
    breathing.every((key: any) => key.s[1] >= 95),
    "Belly breathing must not squash the character",
  );
});

test("working has a laptop and independently animated typing paws, hidden in other poses", () => {
  for (const name of [
    "desk-lid",
    "desk-keyboard",
    "desk-left-paw-mint",
    "desk-right-paw-mint",
  ]) {
    assert.equal(opacity(name, "working"), 100);
    for (const pose of ["idle", "sleep", "held"])
      assert.equal(opacity(name, pose), 0);
  }
  assert.equal(opacity("left-paw-mint", "working"), 0);
  assert.equal(opacity("right-paw-mint", "working"), 0);
  const taps = (side: string) =>
    layer(`desk-${side}-paw`).ks.r.k.filter(
      (key: any) => key.t >= segments.working[0] && key.t < segments.working[1],
    );
  assert.ok(
    taps("left").length >= 8,
    "Typing needs a burst of taps, not a single wave",
  );
  assert.notDeepEqual(
    taps("left"),
    taps("right"),
    "Hands must alternate, not move in unison",
  );
});

test("the sleeping tail curls above the back instead of lying beside the paws", () => {
  const top = (name: string) =>
    Math.min(
      ...layer(name).shapes[0].ks.k.v.map((point: number[]) => point[1]),
    );
  assert.ok(
    top("nap-tail-mint") < top("nap-belly") - 20,
    "The sleeping tail must rise above the back",
  );
  assert.equal(opacity("nap-tail-mint", "sleep"), 100);
  assert.equal(opacity("nap-tail-mint", "idle"), 0);
});

test("sleep letters drift upward and fade, and never appear in awake poses", () => {
  const [start, end] = segments.sleep;
  for (let index = 1; index <= 4; index++) {
    const glyph = layer(`nap-z-${index}`);
    assert.equal(
      glyph.ty,
      4,
      "Sleep letters must be vector shapes, not font assets",
    );
    const opacityKeys = glyph.ks.o.k.filter(
      (key: any) => key.t >= start && key.t < end,
    );
    assert.ok(
      opacityKeys.some((key: any) => key.s[0] > 0),
      "The Z must become visible during sleep",
    );
    assert.equal(opacityKeys[0].s[0], 0);
    assert.equal(
      opacityKeys.at(-1).s[0],
      0,
      "Fade out before resetting the drift",
    );
    const positionKeys = glyph.ks.p.k.filter(
      (key: any) => key.t >= start && key.t < end,
    );
    assert.ok(
      positionKeys.some((key: any) => key.s[1] < positionKeys[0].s[1]),
      "The Z must drift upward",
    );
    for (const pose of [
      "idle",
      "walk",
      "curious",
      "working",
      "celebrate",
      "held",
    ]) {
      assert.equal(
        opacity(glyph.nm, pose),
        0,
        `No sleep letters during ${pose}`,
      );
    }
  }
});

test("every loop closes seamlessly and transition endpoints match their destination poses", () => {
  for (const item of animation.layers) {
    for (const property of Object.values(item.ks) as any[]) {
      if (!property.a) continue;
      for (const pose of [
        "idle",
        "walk",
        "curious",
        "working",
        "sleep",
        "celebrate",
        "held",
        "waiting",
      ]) {
        const [start, end] = segments[pose];
        assert.deepEqual(
          valueAt(property, start),
          valueAt(property, end - 0.001),
          `${item.nm} ${pose} loop seam`,
        );
      }
      for (const pose of ["sleep", "working", "waiting"]) {
        for (const [clip, from, to] of [
          [`${pose}-in`, "idle", pose],
          [`${pose}-out`, pose, "idle"],
        ]) {
          assert.ok(segments[clip], `Missing ${clip}`);
          assert.deepEqual(
            valueAt(property, segments[clip][0]),
            valueAt(property, segments[from][0]),
            `${item.nm} ${clip} entry`,
          );
          assert.deepEqual(
            valueAt(property, segments[clip][1] - 0.001),
            valueAt(property, segments[to][0]),
            `${item.nm} ${clip} exit`,
          );
        }
      }
    }
  }
});
