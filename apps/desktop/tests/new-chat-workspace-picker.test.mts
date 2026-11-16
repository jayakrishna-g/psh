import assert from "node:assert/strict";
import test from "node:test";

import {
  filterWorkspacePickerOptions,
  findMostRecentWorkspace,
  type WorkspacePickerOption,
} from "../src/renderer/src/features/chat/components/new-chat-workspace-picker.ts";

const workspaces: WorkspacePickerOption[] = [
  {
    id: "older-local",
    label: "Alpha",
    kind: "local",
    targetId: "local",
    workspaceRoot: "/projects/alpha",
    lastUsedAt: "2026-08-29T12:00:00.000Z",
  },
  {
    id: "newer-local",
    label: "Beta",
    kind: "local",
    targetId: "local",
    workspaceRoot: "/projects/beta-service",
    lastUsedAt: "2026-08-31T12:00:00.000Z",
  },
  {
    id: "remote",
    label: "Remote project",
    kind: "ssh",
    targetId: "host-1",
    workspaceRoot: "/srv/remote",
    lastUsedAt: "2026-09-01T12:00:00.000Z",
  },
];

test("workspace picker always returns the selected target in recency order", () => {
  assert.deepEqual(
    filterWorkspacePickerOptions(workspaces, "local", "").map(
      (workspace) => workspace.id,
    ),
    ["newer-local", "older-local"],
  );
  assert.equal(findMostRecentWorkspace(workspaces, "local")?.id, "newer-local");
});

test("workspace picker prefix-matches project names and paths without changing recency", () => {
  assert.deepEqual(
    filterWorkspacePickerOptions(workspaces, "local", "beta").map(
      (workspace) => workspace.id,
    ),
    ["newer-local"],
  );
  assert.deepEqual(
    filterWorkspacePickerOptions(workspaces, "local", "PROJECTS/ALPHA").map(
      (workspace) => workspace.id,
    ),
    ["older-local"],
  );
  assert.deepEqual(
    filterWorkspacePickerOptions(workspaces, "local", "service").map(
      (workspace) => workspace.id,
    ),
    [],
    "matches in the middle of a project name must not be returned",
  );
});
