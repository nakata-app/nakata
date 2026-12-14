# Agent Desktop command parity

**Reference:** installed upstream agent-desktop 1.3.1 on macOS arm64. The CLI command catalogue is captured by src/tools/agent-desktop-extended.ts and locked by the parity test in src/tools/agent-desktop-extended.test.ts.

**Result:** 58 of 62 top-level command names are exposed as typed Nakata tools or typed action variants. The remaining four (key-down, key-up, mouse-down, mouse-up) are explicitly marked reserved because the upstream safety/policy layer does not deliver them in the supported stateless operation. Nakata does not claim those four are working actions.

| Upstream command | Nakata surface | Status |
|---|---|---|
| snapshot | ComputerSnapshot | Supported |
| find | ComputerFind | Supported |
| screenshot | ComputerScreenshot | Supported |
| get | ComputerGet | Supported |
| is | ComputerIs | Supported |
| click | ComputerAct:click | Supported |
| double-click | ComputerAct:double-click | Supported |
| triple-click | ComputerTripleClick | Supported |
| right-click | ComputerAct:right-click | Supported |
| type | ComputerAct:type | Supported |
| set-value | ComputerAct:set-value | Supported |
| clear | ComputerAct:clear | Supported |
| focus | ComputerAct:focus | Supported |
| select | ComputerAct:select | Supported |
| toggle | ComputerAct:toggle | Supported |
| check | ComputerAct:check | Supported |
| uncheck | ComputerAct:uncheck | Supported |
| expand | ComputerAct:expand | Supported |
| collapse | ComputerAct:collapse | Supported |
| scroll | ComputerAct:scroll | Supported |
| scroll-to | ComputerAct:scroll-to | Supported |
| press | ComputerAct:press | Supported |
| key-down | reserved: upstream reports ACTION_NOT_SUPPORTED | Reserved upstream |
| key-up | reserved: upstream reports ACTION_NOT_SUPPORTED | Reserved upstream |
| hover | ComputerHover | Supported |
| drag | ComputerDrag | Supported |
| mouse-move | ComputerRawPointer:move | Supported |
| mouse-click | ComputerRawPointer:click | Supported |
| mouse-down | reserved: upstream reports POLICY_DENIED/ACTION_NOT_SUPPORTED | Reserved upstream |
| mouse-up | reserved: upstream reports POLICY_DENIED/ACTION_NOT_SUPPORTED | Reserved upstream |
| mouse-wheel | ComputerRawPointer:wheel | Supported |
| launch | ComputerLaunchApp | Supported |
| close-app | ComputerCloseApp | Supported |
| list-windows | ComputerListWindows | Supported |
| list-displays | ComputerListDisplays | Supported |
| list-apps | ComputerListApps | Supported |
| focus-window | ComputerFocusWindow | Supported |
| resize-window | ComputerManageWindow:resize | Supported |
| move-window | ComputerManageWindow:move | Supported |
| minimize | ComputerManageWindow:minimize | Supported |
| maximize | ComputerManageWindow:maximize | Supported |
| restore | ComputerManageWindow:restore | Supported |
| list-surfaces | ComputerListSurfaces | Supported |
| open-system-surface | ComputerOpenSystemSurface | Supported |
| list-notifications | ComputerListNotifications | Supported |
| dismiss-notification | ComputerDismissNotification | Supported |
| dismiss-all-notifications | ComputerDismissAllNotifications | Supported |
| notification-action | ComputerNotificationAction | Supported |
| clipboard-get | ComputerClipboardRead | Supported |
| clipboard-set | ComputerClipboardWrite | Supported |
| clipboard-clear | ComputerClipboardClear | Supported |
| wait | ComputerWait | Supported |
| status | ComputerStatus | Supported |
| permissions | ComputerPermissionStatus/Guide/Request | Supported |
| version | ComputerVersion | Supported |
| batch | ComputerBatch | Supported |
| skills | ComputerSkills | Supported |
| session | ComputerSessionStart/End/List/Gc | Supported |
| cursor-overlay | ComputerCursorOverlay | Supported |
| trace | ComputerTraceShow/Export + per-command trace flags | Supported |
| sandbox | ComputerSandboxStatus/ComputerSandbox + per-command sandbox exec | Supported |
| help | ComputerHelp | Supported |

## Safety and behaviour

- All subprocess execution uses argv arrays and a constrained environment. There is no arbitrary shell command surface.
- Observation tools are read-only. GUI input, app lifecycle, clipboard writes/clear, notification mutations, permission prompts, window changes, session cleanup and batch operations are marked as modifying operations and flow through Nakata's normal tool permission policy.
- Clipboard reads support text, auto-detected content, PNG image and file URLs. Image reads are size-bounded and returned as image attachments. Clipboard writes require exactly one of text, an existing PNG path or existing local file paths.
- Notification mutations require an expected app name or expected title in addition to the 1-based index, protecting against reordered notification stacks.
- Raw screen coordinates and coordinate-based drag endpoints are checked against currently connected display bounds before physical input.
- Element references are snapshot-qualified. UI changes invalidate the refs; take a fresh snapshot before the next element action.
- ComputerBatch is sequential, bounded to 25 steps and non-atomic. Each native step retains Agent Desktop validation and policy checks.
- Trace export refuses to overwrite existing files. Screenshot recording is explicitly opt-in because screenshots can contain sensitive data.
- Unsupported operating-system surfaces and missing macOS permissions are reported by the upstream CLI rather than being silently treated as supported.

## macOS notes

- Accessibility and Screen Recording permissions are checked independently through ComputerPermissionStatus.
- ComputerPermissionGuide opens the macOS permission guide; ComputerPermissionRequest asks macOS to present the relevant prompts. Neither silently grants permission.
- Physical cursor movement, hover, drag, and raw pointer actions use headed mode and are verified through native delivery results.
- Notification Center and menu-bar surfaces are OS-specific. The platform-specific upstream guide is available through ComputerSkills.
- key-down, key-up, mouse-down, and mouse-up remain reserved upstream operations; ComputerAct supports full named key-combo input through the upstream key policy instead.

## Verification

The parity test asserts 62 unique upstream command entries (61 operational commands plus `help`), 58 supported mappings, and exactly four reserved operations. Tool tests cover clipboard image payloads, notifications, windows, apps, permissions, sessions, trace, batch, sandboxes, wait modes, drag coordinates, cursor overlay and raw pointer bounds.
