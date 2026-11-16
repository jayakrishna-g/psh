import assert from "node:assert/strict";
import test from "node:test";
import { layoutGitGraph } from "../src/renderer/src/features/git/lib/graph-layout.ts";

test("graph lanes preserve both sides of a merge until they join their common ancestor", () => {
  const rows = layoutGitGraph([
    { hash: "merge", parents: ["main", "feature"] },
    { hash: "main", parents: ["base"] },
    { hash: "feature", parents: ["base"] },
    { hash: "base", parents: [] },
  ]);
  assert.equal(rows[0].edges.filter((e) => e.fromNode).length, 2);
  assert.equal(rows[1].edges.filter((e) => !e.fromNode && !e.toNode).length, 1);
  assert.equal(rows[2].edges.find((e) => e.fromNode)?.to, rows[3].column);
  assert.equal(rows[3].edges.filter((e) => e.fromNode).length, 0);
  assert.ok(rows.every((r) => r.width >= r.column + 1));
});

test("unrelated roots start new graph lines without inventing parents", () => {
  const rows = layoutGitGraph([
    { hash: "a", parents: [] },
    { hash: "b", parents: [] },
  ]);
  assert.deepEqual(
    rows.map((row) => row.edges),
    [[], []],
  );
});
