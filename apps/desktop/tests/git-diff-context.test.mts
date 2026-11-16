import assert from "node:assert/strict";
import test from "node:test";
import { sourceControlDiffContext } from "../src/renderer/src/features/git/lib/diff-context.ts";

test("the active diff offers whole-file index actions", () => {
  const file = {
    path: "src/file.ts",
    status: "M",
    staged: true,
    unstaged: true,
  };
  assert.equal(
    sourceControlDiffContext({ ...file, area: "staged" }, "HEAD").fileAction,
    "unstage",
  );
  assert.equal(
    sourceControlDiffContext({ ...file, area: "unstaged" }, "HEAD").fileAction,
    "stage",
  );
  assert.equal(sourceControlDiffContext(file, "HEAD").fileAction, undefined);
  assert.equal(
    sourceControlDiffContext({ ...file, area: "staged" }, "main").fileAction,
    undefined,
  );
  assert.equal(
    sourceControlDiffContext(
      { ...file, conflicted: true, area: "unstaged" },
      "HEAD",
    ).fileAction,
    "stage",
  );
  assert.equal(sourceControlDiffContext({ ...file, area: "unstaged" }, "HEAD").canRevert, true);
  assert.equal(sourceControlDiffContext({ ...file, area: "staged" }, "HEAD").canRevert, false);
  assert.equal(sourceControlDiffContext(file, "HEAD").canRevert, false);
  assert.equal(sourceControlDiffContext({ ...file, conflicted: true, area: "unstaged" }, "HEAD").canRevert, false);
});

test("annotations identify the file relative to the workspace across nested repositories", () => {
  const file = { path: "src/file.ts", status: "M" };
  assert.equal(
    sourceControlDiffContext(file, "HEAD").workspacePath,
    "src/file.ts",
  );
  assert.equal(
    sourceControlDiffContext({ ...file, repositoryPath: "." }, "HEAD")
      .workspacePath,
    "src/file.ts",
  );
  assert.equal(
    sourceControlDiffContext(
      { ...file, repositoryPath: "packages/server" },
      "HEAD",
    ).workspacePath,
    "packages/server/src/file.ts",
  );
  assert.equal(
    sourceControlDiffContext({ ...file, workspacePath: "file.ts" }, "HEAD")
      .workspacePath,
    "file.ts",
  );
  assert.equal(
    sourceControlDiffContext({ ...file, workspacePath: null }, "HEAD")
      .workspacePath,
    null,
  );
});

test('rename entries use whole-file staging while unsafe unstaged revert stays disabled', () => {
  for (const area of ['staged', 'unstaged'] as const) {
    const context = sourceControlDiffContext({ path: 'new.txt', old_path: 'old.txt', status: 'R', staged: true, unstaged: true, area }, 'HEAD');
    assert.equal(context.fileAction, area === 'staged' ? 'unstage' : 'stage');
    assert.equal(context.canRevert, false);
  }
});
