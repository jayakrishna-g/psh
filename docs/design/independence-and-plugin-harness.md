# Independent desktop and plugin harness

Status: proposal, for review before any code changes.

Cairnly is split into two repositories:

- `cairnly`: this repository, holding the desktop app, the CLI, the VS Code extension and the Python runtime.
- `cairnly-cloud`: the hosted services.

The direction:

- **The desktop is an independent application**, like VS Code or t3code. It works fully with no account and no hosted service.
- **Cairnly Cloud is optional.** Users who want hosted models, sharing or a catalog can connect to it.
- **The runtime becomes a pure-Python agent harness built on pydantic-ai.** Everything is a plugin, in the spirit of the pi harness and DeepSeek's harness. A plugin is a pydantic-ai capability shipped as a pip package.

The work comes in two stages. Stage 1 can ship by itself. Stage 2 builds on the seams Stage 1 creates.

---

## Stage 1: the desktop works without Cairnly Cloud

### What ties the desktop to the cloud today

**Release builds refuse to start without cloud configuration.** `apps/runtime/local_runtime/settings.py:466-482` requires all three of:

- `SUPABASE_URL`;
- the anon key;
- `CAIRNLY_MESH_SECRET`.

**The UI is gated on sign-in:**

- `-layout.tsx` (around lines 204, 222 and 883) renders `<LoginPage/>` for a signed-out user.
- `orchestrator.ts` `_dispatchMessage` (around line 1713) rejects most messages while signed out. `applyLoginRequiredState` (around line 2715) enforces this.

**Ownership falls back inconsistently.**

- Ownership comes from `effective_identity()` (`facade.py:536-547`). With no sign-in it falls back to `$USER`.
- Chats created while signed in are owned by the Supabase UUID instead (`sessions.py:472`).
- Signing out therefore hides a user's own chats.

**SSH is hard-gated on an account:**

- `currentSshAvailability`;
- `space-manager.ts:187`;
- `ssh/service.ts:1017`;
- the remote runtime's `--user-id`;
- the 409 at `auth/http_router.py:181`.

**The user id is used for things that are not cloud features:**

- PostHog identify;
- ghost mode;
- the desktop pet and the tray;
- query-cache keys built from `user.id`.

**Cloud-only features that the desktop calls:**

| Feature | Cloud endpoint |
| --- | --- |
| Hosted models | Kong → llm-proxy |
| Catalog, store, update feed and secrets | Kong → marketplace `/v1/store/*` |
| Services banner | Kong `/health` |
| Shares and feedback | BFF (mesh-signed) |
| Chat mode | Embedded web-client |
| Registry | Optional registry service |
| MR Hub | Broken: `kong.yml` has no `/mr-hub` route |
| `/client-manifest` | Dead: nothing implements it |

These already work without an account:

- your own provider keys (BYO keys);
- ACP agents;
- the local runtime itself, which is unscoped under `~/.cairnly`.

### Changes

1. **Local profile.**
   - On first run, create `~/.cairnly/profile.json` holding a stable random `id`, a display name (default: the OS user name) and an optional avatar.
   - This profile is the identity for everything local: chat ownership, ghost mode, the pet, the tray and query-cache keys.
   - `effective_identity()` returns the local profile, never `$USER` and never the cloud UUID.

2. **No login gate.**
   - Remove `<LoginPage/>` from the layout.
   - Remove the signed-out rejection from `_dispatchMessage`.
   - Replace `applyLoginRequiredState` with a per-feature check, `cloudFeatureAvailable(feature)`.
   - "Signed out" is no longer an app state. "Not connected to Cairnly Cloud" is a state of individual features.

3. **Connect to Cairnly Cloud, optionally.**
   - Supabase sign-in moves under Settings → Accounts → Cairnly Cloud, and into inline "Connect" prompts on cloud-only features.
   - The cloud session is stored apart from the local profile and is linked to it.
   - A 401 from a cloud call disconnects only the cloud account. It never logs the user out of the app.

4. **Release builds need no secrets.**
   - Drop the required-settings check.
   - `SUPABASE_URL` and the anon key become an optional default cloud endpoint, which users can override.
   - Stop embedding `CAIRNLY_MESH_SECRET` in the desktop entirely. Mesh signing is a service-to-service concern, so the cloud must authenticate desktop calls with the user's access token instead (a `cairnly-cloud` change).

5. **Model access without the cloud.**
   - BYO keys and local providers (Ollama, LM Studio, any OpenAI-compatible endpoint) are first-class options in onboarding.
   - Hosted models through llm-proxy are one provider among several, shown when connected.

6. **Catalog and updates.**
   - App updates come from GitHub Releases through electron-updater, not from the marketplace feed.
   - The skills/MCP catalog becomes a public, static index: JSON in a GitHub repo or on a CDN. The marketplace can serve the same format to connected users.

7. **No telemetry.**
   - The app sends no usage data, and there is nothing to opt in to.
   - PostHog, the scheduler metric feed and the OpenTelemetry packages are removed.

8. **SSH without an account.**
   - Remote runtimes run under the local profile id.
   - Cloud token staging (`stage-auth`) happens only when the user is connected, and only for cloud features on the remote.

9. **Chat ownership migration.**
   - An existing install keeps its owner id as the profile id, because Space Assistant chat ids, private memory folders and SSH data folders are derived from it. Only new installs get a random id.
   - A cloud user id is preferred over `$USER`; among several, the one with the most chats wins. The other owners' chats move to it, after a backup of the database.
   - It runs on startup, once per data directory (`profile/owner.py`). A failed move is rolled back and retried on the next start.

10. **Clean-up.**
    - Remove the MR Hub client, or hide it behind the cloud flag until `cairnly-cloud` routes it.
    - Remove the `/client-manifest` calls.
    - The services banner shows only when connected.

### How we will know Stage 1 is done

- A release build with no environment variables starts, chats with a BYO-key or local model, and uses SSH, scheduled tasks, skills and MCP, all without ever showing a sign-in screen.
- Connecting to Cairnly Cloud adds hosted models, sharing, feedback and the store. Disconnecting removes only those.
- The existing chats of a previously signed-in user are still visible after the upgrade.
- Tests drive these paths through the IPC handlers and runtime HTTP routes. There are no source-text assertions; see `AGENTS.md`.

---

## Stage 2: the runtime as a plugin harness

### Model

The harness has a small kernel and treats everything else as a plugin.

**The kernel** has three responsibilities:

- load plugins in dependency order;
- own configuration and profiles;
- build a pydantic-ai `Agent(capabilities=[...])` for each turn.

**A plugin is a pip package.** There are no plugin folders and no trust prompt. Installing a package is the trust decision, as it is for any Python dependency.

Plugins load in two ways.

1. **Any pydantic-ai capability, directly.** Community packages such as `pydantic-ai-todo`, `pydantic-ai-skills` and the other `pydantic-ai-*` capabilities load by import path or serialization name in config:

   ```toml
   # ~/.cairnly/config.toml
   [plugins]
   capabilities = [
     "some_package:SomeCapability",
     { spec = "Thinking", options = { effort = "low" } },
   ]
   ```

   A project's own `.cairnly/config.toml` is not read: naming a capability runs code, so opening a checked-out repository must not be able to do it. `pydantic_ai_todo:TodoCapability` loads, but its tools are left out unless the built-in `todo` plugin is disabled.

   Spec names resolve through pydantic-ai's `get_serialization_name()` / `from_spec()`, the same mechanism as `custom_capability_types=`.

2. **Cairnly plugins, through an optional entry point.** A package that needs more than a capability declares a `cairnly.plugins` entry point. Examples of "more": settings, HTTP routes, desktop UI contributions, background jobs or services.

   ```toml
   [project.entry-points."cairnly.plugins"]
   cloud = "cairnly_cloud_plugin:plugin"
   ```

   The entry point exposes a `CairnlyPlugin` object:

   ```python
   class CairnlyPlugin(Protocol):
       name: str
       provides: tuple[str, ...]  # services this plugin offers, e.g. "session_store"
       requires: tuple[str, ...]  # services it needs; this decides load order
       def settings_model(self) -> type[BaseModel] | None: ...
       def capabilities(self, ctx: PluginContext) -> Sequence[AbstractCapability]: ...
       def routes(self, ctx: PluginContext) -> APIRouter | None: ...
       async def start(self, ctx: PluginContext) -> AsyncExitStack: ...  # disposers for unload
   ```

   Entry points come from the standard pip mechanism (`importlib.metadata.entry_points(group="cairnly.plugins")`), so `pip install cairnly-plugin-foo` (or `uv add`) is the whole install story.

The ideas taken from DeepSeek's harness:

- No privileged core: built-in features ship as plugins in this repo, the same way third-party ones do.
- Plugins declare the services they need, and these declarations decide load order (`requires`/`provides`, like its `inject`).
- Unloading is clean through disposers (`AsyncExitStack`, like its `ctx.effect`).
- Profiles compose plugin sets.

### Services are swappable

Each of these is a named service with one default plugin, and another plugin can replace it:

- `session_store`: chat persistence;
- `model_registry`: providers and models;
- `sandbox`: command and file execution;
- `approvals`: tool approval policy;
- `credentials`: the secret store;
- `transport`: AG-UI, ACP or JSON-RPC.

### Profiles

| Profile | Adds to the base kernel |
| --- | --- |
| `desktop` | The default services, AG-UI transport, desktop routes, and every built-in capability |
| `headless` | CLI and JSON-RPC transport, no desktop routes |
| `sdk` | Embeddable in Python; no transport |
| `cloud` | `desktop` plus the Cairnly Cloud plugin (hosted models, shares, store) |

### Migration

1. **Formalise the existing registry.** Done; see `docs/flows/plugins.md`.
   - `local_runtime/harness/capabilities/registry.py` (`harness_capability`) and `builder.py` (`HarnessCapabilityBuilder`) already treat capabilities as plugins.
   - Add config-driven loading of import paths and spec names, the `cairnly.plugins` entry-point group, and `requires`/`provides` ordering.
2. **Move the built-ins behind the same interface,** one at a time. Done: time, todo, web, memory, plan, inline_html, transcript and personalization. Left: artifact, console, image, subagent, runtime_mcp and bots. Scratchpad stays in the runtime: it carries the user's attachments, so it is not optional. Use community packages where they exist, as todo does with `pydantic-ai-todo`.
3. **Move the subsystems to plugins:** skills, MCP, scheduled tasks, bots, the marketplace client, MR Hub, and Cairnly Cloud (connected account, hosted models, shares). After this step, Stage 1's "connected" checks become "is the cloud plugin loaded and connected".
4. **Make the services swappable:** `session_store`, `model_registry`, `sandbox`, `approvals`, `credentials`.
5. **Move the desktop to AG-UI.**
   - pydantic-ai supports AG-UI. The desktop's chat types move to AG-UI events.
   - The vendored `cairnly_sdk` chat types and `packages/runtime-bindings` shrink to what is left.
   - ACP stays for interop with other agents.
6. **Add a plugin manager in the desktop.**
   - Settings → Plugins lists installed packages and their settings, and installs or removes packages into the runtime's environment with `uv`.
   - A public index lists known community capabilities.

### How we will know Stage 2 is done

- `pip install pydantic-ai-<something>` plus one line of config adds a capability, with no Cairnly code changes.
- Removing a built-in plugin from the profile removes its tools and routes, and nothing else breaks.
- The `headless` profile runs a turn from the CLI without the desktop routes loaded.

---

## Open questions

- **Isolation:** should plugins run in the runtime's own virtualenv, or in a separate plugins venv layered on top? A separate venv protects the runtime's pinned dependencies, at the cost of resolution complexity.
- **Desktop UI contributions:** do plugins get renderer UI (panels, settings forms), and if so through what boundary? Settings could be generated from `settings_model()` JSON Schema at first.
- **Cloud authentication:** what replaces the mesh secret for desktop → cloud calls? This is decided in `cairnly-cloud`.
