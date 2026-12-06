# Cairnling

Cairnly Desktop's mint, fox-like companion, sharing one transparent, always-on-top OS window with its chat and Notifications panels.
The approved concept is archived in [the design folder](../../../../../../../docs/design/cairnling/concept.png).

## Interaction

- Enabled by default; Settings → Pet contains visibility, display mode, a configurable toggle shortcut, animation and position reset. Display offers Show on shortcut (default) or Always show Pet. Shortcut-only keeps the mascot and panels hidden until invoked, then hides the host again on dismissal. Preferences saved before shortcut-only became the default (store v22) move to it once, since they all carried the old always-show default. Disabling Show Pet still allows a standalone chat panel. The chat uses fixed dark glass at the 4% transparency setting; color/transparency and native roaming controls are not exposed.
- Hover or keyboard focus reveals a compact dark pill: new chat and notifications. Clicking the mascot does not open the selected Pet chat (formerly Ghost); the global shortcut or explicit menu action does. The new-chat icon opens only a compact input: Enter submits, Shift+Enter adds a line, and Escape collapses without losing the draft. Only submission creates a fresh chat. Main hands its prompt to the standard `ChatShell` composer, which selects a valid model and owns admission, attachments, errors and recovery. A sender- and account-validated one-shot claim prevents automatic resubmission on reopen. Failed admission leaves the editable draft in the allocated chat; a failed handoff keeps it in the compact input.
- The bell opens an app-styled panel, not an Electron menu. It projects the sidebar's unread/input priority into Waiting for input and Unread tasks. Rows show only the task title and workspace, without status descriptions or timestamps; section headings have no counts. Rows open their existing chat in Desktop through a validated target. The bell badge is hidden at zero and caps visually at 99+ while its accessible label retains the exact count.
- Keyboard: Tab to the pet, arrows to move, Shift+arrow for larger steps, Home to reset. Tab again reaches the hover actions; Shift+F10 or right-click opens native activity and pet controls. Enter/Space on the mascot does not open a chat. Escape closes compact panels; pointer cancellation, lost capture, resize, and window suspension cancel a drag without saving its partial position.
- The detached mascot stays centered above its controls (no automatic native-window roaming). In the in-app preview, after 14 seconds without interaction or an active task it takes a short horizontal walk. After 60 seconds it naps. It does not monitor global keyboard or mouse input.
- Working animation and completion celebrations are scoped to the current workspace. Opening the native menu refreshes `/api/runtime/activity` through runtime-bindings for all currently connected local/SSH runtimes, with a bounded two-second probe. Counts represent active chat agents, not individual child agents or shell processes; a chat with background work remains running. Rows open that chat in Desktop. Failed/unavailable probes show unavailable status, not zero or stale counts. No new polling loop, endpoint, or Electron permission is added.
- System reduced motion or the manual animation-off control uses a static SVG with no roaming, while retaining the saved roaming preference. Hidden documents pause animation; the floating pet stays visible and animates when unfocused. Disabling the mascot hides and pauses it; an open conversation remains visible as a standalone panel. A canvas too small for the 88px pet hides it until it fits again.
- Visibility, animation and roaming persist in renderer preferences, synchronized across the main and pet windows. The native desktop position persists separately in Electron-store (`petWindowBounds`); drag and arrow keys move the OS window. Reset puts it near the desktop's bottom-right corner. Invalid or disconnected-display positions fall back on the next creation. Automatic walking never moves the native window or writes preferences every frame.
- Movement requests animation frames only while walking; idle and reactions use deadlines, and sleeping/suspended states have no movement timer. Lottie owns the separate pose animation. Static mode does not load the animated player; animation failures fall back to SVG and cannot crash the app.
- The transparent native window is 180×176 collapsed, up to 520×376 while composing, 420×520 for notifications, and 720×640 for the shared App Shot picker, clamped to the current display. Full chat uses its saved size (760×500 initially), with 176px above it when the mascot is enabled. The mascot anchor and conversation bounds are persisted separately. Lists scroll within the native window. Controls use shared components and English/Chinese labels.
- Notifications show the workspace on a second line, or No project for Pet conversations.
- Compact input stays beneath the visible actions toolbar. Switching to Notifications and back preserves its draft and attachments. It supports + file upload, paste and the standard screenshot picker (ten files, 20 MiB total). The native one-shot handoff carries files into Scratchpad and waits for staging before submitting, including attachment-only prompts. Failed uploads retain an editable full-composer draft.
- Pet chats appear directly under No project, without a workspace folder or chat breadcrumb. New Chat offers Work in no project using the same internal storage. New/unconfigured Pet chats inherit the configured default model and mode; existing chat overrides are not reset.

## Window lifecycle

`DesktopPetWindowController` owns the single hidden auxiliary window created for an authenticated session. `/pet` shows the mascot when enabled and mounts `PetChatPanel` on the first conversation opening. `GhostModeController` coordinates chat selection, shortcut invocation and capture without allocating another window. Logout/account switch destroys the shared renderer and clears activity. Main forwards existing sidebar/unread state to the companion; no parallel polling or stream registry is created. The compact input never submits directly to Runtime: the full Pet composer owns the conversation. Pet renderers do not install main-window notification consumers or dock command listeners. Quick compose only captures when explicitly requested through the shared App Shot picker.

When the mascot is enabled, the full Pet panel is laid out directly below it inside the same window. Moving the mascot or chat drag handle moves this one host; resizing clamps it to the display. Switching to compact input or Notifications changes the active panel without transferring native focus. Once opened, the conversation stays mounted while hidden so its draft, attachments and streaming state survive these switches. Panel dismissal cancels pending opening/capture work, never a running Runtime turn. External blur collapses a conversation back to the mascot; Escape and Close also collapse it. In shortcut-only mode or with the mascot disabled, those actions hide the host instead. The full chat has no New chat or Pin controls; New chat stays in the outer Pet actions toolbar. The global shortcut remains available.

The host uses Electron's `panel` type on macOS with all-Spaces/fullscreen-auxiliary visibility, `fullscreenable: false` and first-mouse acceptance. It is never a fullscreen primary, retaining the borderless AppKit transition fix. The collapsed mascot does not take focus when first shown, has no frame/shadow, and does not hide on blur. Opening full chat focuses the same native host. Windows/Linux use a regular transparent always-on-top window (Linux also requests all-workspace visibility). No additional native library is needed. Passive pet animation does not acquire a power-save-blocking lease; a visible full chat does. Quit destroys the window; hiding the main window leaves the pet running.

## Art and motion

Cairnling and imported Codex pets use the same Pet motion triggers: hover or keyboard focus greets with a wave, active work uses the working/running pose, a completed turn celebrates, and idle time leads to sleep/waiting. Dragging interrupts a greeting. In the in-app preview, walking chooses the imported package's right or left running frames rather than mirroring one direction. The detached mascot stays in place, so it does not trigger walking. Codex-only failed and review animations are not yet connected to Pet activity events.

`scripts/generate-cairnling.mjs` is the editable named-layer geometry/motion master. It generates the static `assets/cairnling.svg` and a 256×256, 60 fps, entirely vector `assets/cairnling.json`, with seven loops and four short transition clips. No raster assets, embedded fonts, expressions, remote assets, or external services are required to render it.

| Segment   | Frames (end exclusive) | Motion                                     |
| --------- | ---------------------- | ------------------------------------------ |
| idle      | 0–180                  | Breathing, blinking, ear flicks, tail sway |
| walk      | 180–216                | Alternating steps, squish and ear bounce   |
| curious   | 216–306                | Head tilt and paw wave                     |
| working   | 306–426                | Laptop, alternating typing paws, reading pauses and focused gaze |
| sleep     | 426–606                | Belly-down rest, head on paws, raised curled tail, breathing and drifting Zzz letters |
| celebrate | 606–690                | Anticipation, happy hop and soft landing   |
| held      | 690–780                | Gentle dangling sway                       |
| sleep-in / sleep-out | 780–789 / 789–798 | Settle onto the paws / wake up (150ms each) |
| working-in / working-out | 798–807 / 807–816 | Bring out / put away the laptop (150ms each) |

Change the generator rather than editing generated JSON. Shape leaves carry both pose and expression visibility because Lottie null layers do not pass opacity to child shapes. Sleep has a separate resting silhouette, not a compressed standing body; the laptop and wrists are independently layered. Loop endpoints match, and transitions use Lottie's segment queue before looping the destination. Dragging and interrupted transitions switch immediately and discard stale clips. Pausing preserves the displayed frame; a state change while paused selects the new pose without replaying an unseen transition. The fixed 88px hit area, controls, reduced-motion fallback and native-window behavior are unchanged.

From `apps/desktop`:

```sh
npm run generate:cairnling
npm run preview:cairnling
node --import tsx --test tests/desktop-pet.test.mts tests/desktop-pet-animation.test.mts tests/desktop-pet-preferences.test.mts
node --test tests/desktop-pet-window.test.cjs
npm run test:cairnling:ui
# Repeat against the production-built preview:
CAIRNLING_TEST_PRODUCTION=1 npm run test:cairnling:ui
```

Preview: `http://127.0.0.1:4179`. It mounts the production pet surface and Pet settings in an isolated illustrative app canvas, with motion samples and controls for simulated task events, theme, and language. `?floating` exercises the real surface against a fake native-window boundary. The preview uses a separate localStorage key, needs no account/runtime, and is not bundled as an app route. `DesktopPetActivityBridge` supplies real store/bus state from the main app; `FloatingDesktopPet` renders the native companion.

Browser tests start and stop their own loopback server on port 4181, independently of the open preview. Install Playwright Chromium (`npx playwright install chromium`), or point `CAIRNLING_CHROMIUM_PATH` at an existing Chrome executable. Screenshots and failure traces go to the ignored `out/cairnling-test-results/` folder. The browser suite covers compiled transparency styles, Ghost activation, and axe checks on the production settings and preview menu; it does not claim accessibility coverage for the entire desktop app. Native-boundary controller tests cover activity aggregation, chat navigation, unavailable state, refresh, and account-change races.

Native smoke checks: drag and reopen/restart to verify location; hide via the pet menu and restore in Settings → Pet; verify it survives main-window minimize/close and app blur; enter macOS fullscreen and interact with the pet and Ghost while the main window stays responsive. Browser tests do not prove native menu placement or fullscreen Spaces behavior. Windows and Linux require their own native smoke checks.

Browser verification should cover every motion segment, real pointer capture, no chat activation from clicking or dragging the mascot, keyboard movement, reload persistence, reset after roaming, explicit Pet activation, task completion, responsive bounds, live reduced-motion changes, visibility pause/resume, and hide/unmount. JSON validity alone is insufficient evidence that a Lottie asset renders correctly.

See the [verification record](../../../../../../../docs/design/cairnling/README.md) for the checked build and native-app boundary.
