# Computer Use

Nakata provides two complementary desktop-control paths. The original native-host `ComputerUse` tool remains available. The Agent Desktop adapter adds per-app accessibility snapshots, snapshot-qualified refs, physical pointer and keyboard input, window-scoped screenshots, application/window management, clipboard and notification operations, trace capture, and bounded command batches. Nakata's existing Director, permission engine, audit path, and parallel workers remain in charge.

## Pinned adapter

The integration is tested against the official Agent Desktop **1.3.1** native executable. Install it under the current user's Nakata tools directory; this does not install a global command or modify the Nakata package manifest:

macOS / Linux:

    mkdir -p "$HOME/.nakata/tools/agent-desktop"
    npm install --prefix "$HOME/.nakata/tools/agent-desktop" --no-save --package-lock=false --ignore-scripts agent-desktop@1.3.1

The adapter resolves the platform-native executable from that package. To use another reviewed binary, set **NAKATA_AGENT_DESKTOP_BIN** to its absolute path. Agent Desktop state is isolated under **~/.nakata/tools/agent-desktop/state** by default; set **AGENT_DESKTOP_HOME** only when intentionally choosing another state directory.

## Available tools

The full Nakata tool registry exposes the following typed surfaces. Every mutating operation goes through Nakata's ordinary permission gate, hooks, and audit trail.

**Observation and accessibility**
- **ComputerStatus / ComputerPermissionStatus**: inspect adapter health, platform, and nested permission state.
- **ComputerListApps / ComputerListWindows / ComputerListDisplays / ComputerListSurfaces**: inspect running applications, windows, connected displays, and menus/sheets/popovers/alerts.
- **ComputerSnapshot / ComputerFind / ComputerGet / ComputerIs**: inspect one app's accessibility tree, search for controls, read properties, and check element states.
- **ComputerWait**: wait for a time interval, element predicate, window/text match, or OS lifecycle event.
- **ComputerScreenshot**: capture a selected app window as a validated PNG attachment. Screen Recording permission is required.

**Input and application/window control**
- **ComputerAct**: click, double-click, right-click, type, set/clear values, focus, select, toggle/check/uncheck, expand/collapse, scroll, scroll-to, and press an upstream-approved key combination.
- **ComputerHover / ComputerDrag / ComputerPointer / ComputerRawPointer / ComputerTripleClick**: perform visible pointer movement, hover, drag, click, wheel, and triple-click. Coordinate-based operations validate their target against visible window or connected-display bounds before dispatch.
- **ComputerLaunchApp / ComputerCloseApp / ComputerFocusWindow / ComputerManageWindow / ComputerWindow / ComputerOpenSystemSurface**: launch or close applications, focus windows, move/resize/minimize/maximize/restore windows, and open supported OS surfaces.

**Clipboard and notifications**
- **ComputerClipboardRead**: read text, auto-detected content, PNG image, or file URLs from the clipboard. Clipboard contents may be sensitive.
- **ComputerClipboardWrite / ComputerClipboardClear**: write exactly one supported representation (text, PNG, or local file URLs) or clear clipboard contents.
- **ComputerListNotifications / ComputerDismissNotification / ComputerDismissAllNotifications / ComputerNotificationAction**: inspect notifications and invoke supported actions. Mutations require an expected app or title fingerprint to guard against notification reordering.

**Sessions, diagnostics, and batching**
- **ComputerSkills / ComputerVersion / ComputerHelp**: read the skills, version, and command help bundled with the exact native executable.
- **ComputerSessionStart / ComputerSessionEnd / ComputerSessionList / ComputerSessionGc**: manage trace-enabled sessions and their lifecycle.
- **ComputerTraceShow / ComputerTraceExport**: inspect or export a redacted reliability timeline. Trace export refuses to overwrite an existing file.
- **ComputerCursorOverlay**: enable or disable the presentation-only cursor, motion path, click ripple, and target highlight.
- **ComputerBatch**: execute up to 25 supported commands sequentially in one native process. A batch is **not atomic**; successful earlier steps are not rolled back if a later step fails.
- **ComputerSandboxStatus / ComputerSandbox**: inspect sandbox providers (`macos`), list or check local sandboxes, and install/create/start/stop/remove isolated macOS VM sandboxes. Pass `sandbox="<name>"` on any observation or action tool to run it inside a running guest VM via `sandbox exec <name> --`.

The authoritative one-to-one command mapping and supported/reserved status are maintained in [AGENT-DESKTOP-PARITY.md](./AGENT-DESKTOP-PARITY.md).

## macOS permissions

Run **ComputerPermissionStatus** or the native `agent-desktop permissions` and `agent-desktop status` commands to inspect permissions. Accessibility is required for native accessibility operations. Screen Recording is required for ComputerScreenshot. Automation may remain **unknown** until an operation specifically needs it.

**ComputerPermissionGuide** opens the platform-specific guide. **ComputerPermissionRequest** asks macOS to present the relevant permission prompt. Neither tool silently grants permissions or changes TCC settings; grant access yourself in System Settings.

## Reliable interaction loop

1. Call **ComputerSnapshot** for one named application.
2. Use **ComputerFind** or the returned accessibility tree to identify a target.
3. Act only on a fully qualified ref from that exact snapshot.
4. Let Nakata's permission gate approve any mutating action.
5. Take a new snapshot and verify the resulting state.

Refs are snapshot-scoped. UI changes can invalidate them, so observe again after each change. Never retry an action whose delivery is uncertain unless Agent Desktop explicitly reports `retry: "safe"`.

## Safety boundary and upstream limitations

Subprocesses are started with an argv array and a constrained environment, never through a shell. Nakata does not expose arbitrary shell execution through this adapter. Read-only observations are marked read-only; visible input, app/window lifecycle, clipboard writes/clear, notification mutations, permission prompts, session cleanup, and batches are marked as modifying operations.

The pinned upstream catalogue contains 61 operational command names plus its help entry. The parity matrix maps 58 entries to Nakata tools or typed action variants. Four low-level operations—`key-down`, `key-up`, `mouse-down`, and `mouse-up`—remain explicitly reserved because the upstream safety/policy layer does not deliver them in the supported stateless operation. They are not advertised as working Nakata actions.

Unsupported operating-system surfaces and missing permissions are reported by the native adapter; Nakata does not silently pretend they succeeded. Clipboard data and screenshots may contain private information and should be handled accordingly.
