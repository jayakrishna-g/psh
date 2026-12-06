# Runtime Git ownership

Runtime owns Git operations, repository identity, cloning and worktree lifecycles
on the workspace's local or SSH host. Desktop resolves the current authenticated
Runtime endpoint and renders its results. Native pickers, window focus, labels
and Desktop navigation records remain in Electron.

Git on disk is the authority for branches, status, remotes and worktree topology.
Repository identity groups linked worktrees by canonical Git common directory
and identifies independent clones by sanitized remote host/project. Credentials
never become part of a returned identity. React Query owns the renderer cache;
actionable clone/MR matching refreshes identity instead of trusting an offline
snapshot. Zustand retains only UI state.

## Contracts

Typed Git operations are under `/api/workspaces/{workspace_id}/git`. They resolve
registered workspace IDs and reject arbitrary Git arguments, shell commands and
caller-selected repository roots. Host-level clone, repository catalog and MR
checkout operations live under `/api/git`. Both routers use Runtime authentication.

Git is optional at Runtime startup, and Git 2.31 or newer is required when
present (`switch`/`restore`, `--diff-merges`). Worktree listing probes support for
NUL-delimited porcelain and falls back to newline records on Git 2.34 hosts.
The fallback preserves Unicode separators and decodes C-quoted lock/prune
reasons. Registered paths containing literal CR/LF require Git 2.36+; older
Git returns an explicit upgrade error rather than ambiguous worktree records.
GitPython is loaded only when inspecting a repository; if Git is missing,
repository operations return an actionable 503 while the rest of Runtime can
start normally. Invalid or stale MR-cache entries
are omitted from discovery without deleting their files or blocking healthy
checkouts.

The secondary sidebar discovers repositories through the workspace-scoped
`/repositories` endpoint. It includes the workspace's containing repository and
nested repositories, including submodules and worktrees with `.git` files.
Discovery defaults to the root and its direct children (depth 1), never follows
directory symlinks, and skips `.git` and `node_modules`. The sidebar saves per-workspace
discovery settings: maximum depth (0 for root only, -1 for all depths), ignored
folder names, and explicit relative repository paths that bypass depth/exclusions.
It reports incomplete scans after 10,000 directories or 100 repositories.
`repositoryPath` selects a workspace-relative repository root; traversal,
absolute paths and symlinks escaping the workspace are rejected. Git reads and
index/branch/network mutations resolve that selection afresh on each request.
Workspace registration, metadata adoption and managed removal still act on the
registered workspace itself; those lifecycle routes reject a non-default
repository selector rather than silently operating on the containing repository.
Open a nested repository as its own workspace to use those lifecycle actions.

The sidebar keeps staged, unstaged and conflict sections separate. A file with
both index and working-tree edits appears in both relevant sections. Diff tabs
and queries include repository and area identity. Staged diffs compare HEAD to
the index; unstaged diffs compare the index to disk. Discarding unstaged edits
preserves the index. Commit uses staged changes only. Pull requires a clean
working tree and permits fast-forward updates only. The paged graph defaults to Auto: HEAD, its upstream, and a related base
branch (remote default branch, then main/master fallbacks from local refs).
Detached HEAD shows only its ancestry. An explicit All branches selector expands
the graph to all refs. Both modes include parent edges, ref labels, and current
HEAD; changing modes resets pagination and selected commit details. Clicking a
commit opens a read-only multi-file diff in a docked Git workbench tab from the
commit-patch endpoint. Tabs are keyed by repository path and commit hash. Root
commits include initial additions; merge commits compare against the first parent.
Historical patches never include working-tree edits.
Annotated and lightweight tags decorate their commits. Staged hunks can be
unstaged; unstaged hunks can be staged. Hunk mutations refuse renamed or
copied files, which move as whole files. A combined partially staged diff does
not expose an ambiguous hunk mutation. Annotations use workspace-relative paths
and are disabled for files outside a workspace nested inside a repository.

All mutations for linked worktrees share a lock keyed by Git common directory.
The combined commit/push/MR action is one Runtime request and retains that lock
across all steps. It refuses a push branch that differs from the checked-out
branch before committing anything. A failed step reports completed commits and pushes; it never
silently retries or rolls back a successful push.
Subprocess input/output and execution time are bounded. Errors distinguish an
unavailable Runtime or inaccessible directory from a folder that is not a repo.
Git paths remain repository-relative for actions and diffs; status also returns
`workspacePath` for Explorer, with null for files outside a nested workspace.

Managed worktree creation reserves its destination, creates Git state and registers
the workspace in Runtime. Rollback removes only resources owned by that attempt;
uncertain database responses are resolved before cleanup. Dirty/untracked/ignored
files, changed locks, concurrent nested registrations and active agents prevent
unsafe rollback/removal. A successful Runtime transaction survives a failed
Desktop attachment and reports a reopening path. Removing a worktree preserves
Runtime registration and chat history.

Clone/import validates the configured GitLab protocol, authority, installation
path and project. It reserves the destination and uses ephemeral credentials.
Partial clones and successfully cloned repositories with failed registration are
preserved. Normal push and worktree fetch resolve the effective remote URLs,
including Git URL rewrites and push URLs, and use Runtime's encrypted GitLab PAT
only for matching destinations. Tokens stay out of URLs and repository config;
credential-bearing redirects are refused and normal Git hooks are retained.

MR checkouts share the same clone and worktree primitives. New caches are qualified
by repository identity; opaque checkout IDs identify the actual worktree incarnation.
Discovery recognizes previous Electron userData and `~/.cairnly/mr-checkouts` locations.
Refresh fast-forwards safely, preserves local commits and refuses divergent,
dirty, locked or actively-used worktrees. Reopening after a metadata failure can
be retried without deleting history. MR chat association uses the verified path
and repository-qualified keys.

## Worktree metadata and Desktop migration

Runtime persists creation provenance in the workspace table (migration 0005).
Dev startup also adds the nullable `worktree` column to existing ORM-created
databases; `create_all` alone cannot upgrade their workspace table. Existing
workspace records, chat history and worktree metadata survive repeated startup.
Its catalog verifies that provenance against the current worktree incarnation,
then obtains the current branch and topology from Git. Removing and recreating a
worktree at the same path invalidates the old provenance. Client registrations
sharing one path can read the same provenance without merging their chat histories.

Electron no longer writes new Git identities or worktree descriptors. Old
descriptors are private migration input: Runtime's typed adoption endpoint checks
the actual path/common directory and resolves the source workspace on that host.
Electron clears the legacy fields only after acknowledgement, without overwriting
concurrent navigation edits. Failed imports retain their data for retry.

Local and SSH workspace views use endpoint-scoped catalog queries. Per-workspace
errors preserve healthy entries; responses from another endpoint cannot replace
the current view. Reading a disconnected SSH host never initiates a connection.
Mounted but hidden conversations stop Git polling and refresh when revealed.

The native Git runner, parsers, identity watchers, duplicated local/SSH worktree
creation/path logic, MR checkout executor, unused native filesystem Git index and
persisted renderer Git store are removed. Desktop Git targets contain a workspace
ID, with no native path or SSH execution details.

## Verification

| Requirement | Evidence |
| --- | --- |
| Runtime Git operations and authenticated API | Repository and HTTP lifecycle tests: status, literal paths, diffs, staging, conflicts, commits, push, invalid requests and auth |
| Combined commit/push/MR action | Ship tests: all action combinations, selected files, clean repositories, partial failure results and concurrent linked-worktree mutations |
| Consolidated worktree creation/removal | Real repository tests: linked families, races, reservation ownership, rollback, ignored files, locks, active agents and schema upgrade |
| Clone and MR discovery/lifecycle | Real HTTP Git tests: authenticated clone/push/fetch, redirects, duplicate imports, repository-qualified MR IDs, legacy locations and recovery |
| Runtime metadata authority | Adoption/catalog tests: current branch, replaced worktrees, client registrations, invalid legacy data and retained histories |
| Desktop integration and query ownership | Local/SSH transport, endpoint/auth switching, migration, MR matching, query invalidation, visibility polling and filesystem tests |
| Build and source wiring | Runtime bindings, client-core and Electron production build; renderer theme verification; workspace/lazy-Git wiring checks |

Historical verification snapshot (base `568212f38`; these counts are not current-head results):

- **153 Runtime Git/SQL tests pass**, including reopening an existing dev
  database without the new column and preserving its workspaces and chats.
  The expanded Git/persistence run has **265 passes**; its four Scratchpad
  failures also reproduce on unchanged master.
- The complete Desktop suites report **160 passing CJS checks** and **1,117
  passing MTS tests**, with one skipped test. All remaining failures (3 CJS and
  17 MTS) also reproduce in an unchanged master archive; none is introduced by
  this migration. Three obsolete source assertions were updated for Runtime
  ownership. Local HTTP/WebSocket fixtures pass with loopback access enabled.
- Runtime bindings, client-core, Electron production build and renderer theme
  verification pass.
- Desktop TypeScript checking reports 24 diagnostics versus 27 in the unchanged
  master archive, with no new diagnostic messages using the same dependencies
  and generated route input. This is not a passing full typecheck.
- Ruff and `git diff --check` pass.

The historical verification above covers
real temporary Git repositories/HTTP transport and Desktop endpoint adapters.
The standalone editor smoke harness removed from the previous MR is not restored;
regression coverage remains in the ordinary Runtime and Desktop test suites.

Follow-up regression coverage for source control includes:

- Missing and unusable Git executables: Runtime imports succeed and Git operations
  return 503. A real process with an empty PATH and isolated data returns 200 from
  `/health`.
- Stale MR caches alongside healthy checkouts; repository selection and traversal
  rejection; separate index/working-tree diffs; rename unstaging; merge graph and
  tag decoration; fast-forward-only pulls against a temporary bare remote.
- An isolated Electron renderer with mocked Runtime transport checks repository
  switching, staging/unstaging, both diff areas, staged-only commit payloads,
  graph rendering, 320-pixel sidebar overflow and missing-Git error presentation.
  Run it with `node --import tsx --test tests/e2e/source-control.test.mts` from
  `apps/desktop`.

The renderer test does not exercise installed builds or live provider credentials.
Native Windows Runtime regressions and isolated Electron fixtures have since been exercised on a user-provided SSH host. Packaged builds, live provider credentials, and installed Windows/Linux behavior are not established by those checks.

Review follow-ups add coverage for cross-endpoint cache clearing, index-only invalidation, bounded/deduplicated history, atomic branch creation, branch/file ambiguity, rename discard, stable worktree identity markers, and repository selection after discovery changes. Worktree identity markers live in Git administrative directories and preserve existing IDs when first enrolled; read-only repositories retain the legacy identity fallback.
