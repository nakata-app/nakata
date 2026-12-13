# Nakata TUI2 Architecture & Terminal Protocols

Nakata TUI2 is an immediate-mode, zero-React terminal interface (`src/tui2/`). It renders frames directly to ANSI strings and flushes them to stdout.

## Subsystem Layout

| Module | Responsibility | Key Files |
| --- | --- | --- |
| **Markdown & Formatting** | AST parsing, syntax highlighting, OSC 8 hyperlinks, wrapping | `src/tui2/markdown.ts`, `wrap-line.ts`, `syntax-highlight.ts` |
| **Terminal Escape Sequences** | OSC 8 links, OSC 52 clipboard, cursor manipulation | `src/tui2/clipboard.ts`, `terminal-image.ts`, `terminal-title.ts` |
| **Mouse Interaction** | Click-to-copy, URL tap fallback, drag selection, folding | `src/tui2/mouse-handler.ts`, `mouse-protocol.ts` |
| **Keymap & Navigation** | Keystroke dispatch, empty composer Home/End transcript scroll | `src/tui2/keymap.ts`, `entry.ts` |
| **Layout & Views** | Frame assembly, adaptive status bar, overlays, transcript | `src/tui2/view.ts`, `view-state.ts`, `compact-transcript.ts` |

---

## Terminal Protocol Implementations

### 1. OSC 8 Terminal Hyperlinks
- **Format:** `\x1b]8;;<URL>\x1b\\<LABEL>\x1b]8;;\x1b\\`
- **Supported Schemes:** `https://`, `http://`, `file://`, `vscode://`, `cursor://`
- **Preservation Across Lines:** `src/tui2/shared/wrap-line.ts` tokenizes OSC 8 sequences alongside ANSI SGR escape codes. When a long link label wraps across lines, the open OSC 8 anchor tag is closed before the newline and reopened on the next row, preventing broken link targets in terminal emulators.
- **Visible Width:** `ansiVisibleWidth` strips OSC 8 codes cleanly so line measurements match exact column widths.

### 2. OSC 52 Remote SSH Clipboard
- **Format:** `\x1b]52;c;<BASE64>\x07`
- **Multiplexer Passthrough:** `src/tui2/clipboard.ts` wraps the escape sequence with DCS passthrough `\x1bPtmux;\x1b...\x1b\\` when running inside tmux or GNU screen.
- **Hybrid Operation:** `copyToClipboard` emits OSC 52 to stdout (reaching remote SSH clients like iOS Termius, Ghostty, WezTerm, iTerm2) while simultaneously calling macOS `pbcopy` on local machines.

### 3. Click-to-Copy & Tap URL Fallback
- **Mouse Protocols:** Emits DECSET 1000 (normal tracking), 1002 (button-event tracking), and 1006 (SGR extended coordinates).
- **URL Fallback:** If a terminal does not support OSC 8 links, clicking or tapping a line containing a URL (`findUrlInLine` in `src/tui2/mouse-handler.ts`) detects URLs within 2 columns of the click (or the only URL on the row) and emits a `copy-url` effect.
- **Status Toast:** Displays a transient confirmation toast in the status bar (`renderStatusBar` in `src/tui2/view.ts`). The status bar adaptively sizes the toast up to terminal width without truncating URLs at 32 characters or clipping.

### 4. Navigation & Home/End Symmetry
- **Input Empty State:** When the composer input is empty:
  - `End` snaps transcript scroll to 0 (live follow mode).
  - `Home` snaps transcript scroll to `lastMaxScroll` (top of transcript history).
- **Input With Text:** Moves cursor to beginning (`cursor-home`) or end (`cursor-end`) of input text.

### 5. Terminal Image Graphics
- **Detection:** Checked via `NAKATA_TERMINAL_GRAPHICS` or `SVELKA_TERMINAL_GRAPHICS` environment variables.
- **Supported Protocols:**
  - **iTerm2:** Inline base64 escape protocol (`\x1b]1337;File=inline=1;...`).
  - **Kitty:** Chunked graphics protocol (`\x1b_G...;...\x1b\\`).
- **Multiplexers:** Automatically disabled inside tmux / screen unless explicit bypass is configured.
