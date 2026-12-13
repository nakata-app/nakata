export type MouseMode = "select" | "full" | "copy" | "off";

// Full tracking: button press/release (1000) + button-MOTION (1002) + ANY-motion
// (1003, pointer moves with no button held: drives hover glow on messages,
// activity rows, session tabs, and Wire triggers) + SGR coordinates (1006).
// Drag still becomes a Nakata selection; `off`/`native` emits none of these.
const ENABLE_DRAG_TRACKING = "\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h";
const DISABLE_TRACKING = "\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l";
// DECSET 1007: wheel → arrow-key events. Inside the alt screen this makes the
// scroll wheel walk the transcript window instead of silently doing nothing
// (the alt screen has no scrollback to move through).
const ENABLE_ALT_SCROLL = "\x1b[?1007h";
const DISABLE_ALT_SCROLL = "\x1b[?1007l";

/** Alacritty intentionally does NOT implement DECSET 1007 (alternate scroll):
 *  emitting ?1007h there is a no-op, so the wheel silently does nothing in
 *  select/full/copy. It DOES fully support SGR mouse reporting (1000/1006), so
 *  wheel ticks still arrive as SGR button 64/65 → wheelup/wheeldown → scroll.
 *  For Alacritty we therefore skip the 1007 remap and rely on that app-driven
 *  SGR-wheel path, which behaves identically to how 1007 feels elsewhere.
 *  Detected via TERM (Alacritty sets TERM=alacritty) with a TERM_PROGRAM
 *  fallback; both survive because Alacritty sets neither inside plain shells. */
export function isAltScrollUnsupported(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const term = (env.TERM ?? "").toLowerCase();
	const prog = (env.TERM_PROGRAM ?? "").toLowerCase();
	return term.includes("alacritty") || prog.includes("alacritty");
}

/** True when Nakata owns drag selection (it paints the band and routes clicks).
 *  `select`/`full`/`copy` all enable motion tracking, so the mouse-handler must
 *  interpret drags in every one of them; only `off` hands the mouse back to the
 *  terminal. Deriving the handler flag from the mode (instead of a separate
 *  list) is what keeps them from drifting apart: with tracking ON but the
 *  handler flag OFF, the terminal cannot select (Nakata grabbed the mouse) and
 *  Nakata does not either — the "cannot select, cannot copy" dead end. */
export function usesNakataSelection(mode: MouseMode): boolean {
	return mode !== "off";
}

/** Full motion tracking (drag = Nakata selection, so the view can paint its own
 *  reverse-video selection band). `select`/`full`/`copy` all enable it now:
 *  `select` gained motion tracking so the drag highlight is visible in the
 *  default mode too. Only `off` opts out (fully native terminal). The
 *  select-vs-copy difference is copyOnSelect (whether release copies to the
 *  clipboard), NOT whether the band is drawn. */
export function initialMouseMode(
	envValue: string | undefined,
	persisted: MouseMode,
): MouseMode {
	const value = envValue?.trim();
	if (!value) return persisted;
	if (/^(full|sgr|on|true)$/i.test(value)) return "full";
	if (/^copy$/i.test(value)) return "copy";
	if (/^(off|native|0|false)$/i.test(value)) return "off";
	return "select";
}

export function mouseEnterSequence(
	mode: MouseMode,
	env: NodeJS.ProcessEnv = process.env,
): string {
	// `off` means TRUE native terminal: no tracking AND no wheel->arrow remap, so
	// the terminal's own scrollback and drag-selection work exactly like a normal
	// shell (copy via the terminal, no Nakata clipboard). `select`/`full`/`copy`
	// all enable FULL motion tracking so Nakata receives drags and paints its own
	// reverse-video selection band; they differ only in copyOnSelect (copy) and
	// click routing. Native terminal drag-selection is therefore replaced by
	// Nakata's own selection in these modes (use Shift+drag for native select).
	// Nakata paints its own drag selection in every tracked mode, so `select`
	// also needs button-motion events (1002). Click-only tracking (1000 alone,
	// the 832dbd69 "harden interaction modes" regression) never delivers
	// motion, leaving drags frozen with no highlight band and no edge
	// auto-scroll — the reported "can't scroll while selecting" bug.
	const tracking = mode === "off" ? "" : ENABLE_DRAG_TRACKING;
	// Skip 1007 on terminals that ignore it (Alacritty): it would be a no-op and
	// the SGR-wheel path handles scrolling instead. Elsewhere 1007 walks the
	// transcript for select/full/copy.
	const altScroll =
		mode === "off" || isAltScrollUnsupported(env) ? "" : ENABLE_ALT_SCROLL;
	return `\x1b[?1049h${tracking}${altScroll}\x1b[?25l`;
}

export function mouseTransitionSequence(
	previous: MouseMode,
	next: MouseMode,
	env: NodeJS.ProcessEnv = process.env,
): string {
	// On terminals that ignore 1007 (Alacritty), never toggle it: it is a no-op
	// on enable and, more importantly, DISABLE_ALT_SCROLL is harmless but noise.
	const altScrollActive = !isAltScrollUnsupported(env);
	const parts: string[] = [];
	// off ↔ (select/full/copy) is the only tracking-depth boundary now: all three
	// tracking modes use full motion tracking (so the selection band is drawn),
	// so switching among them needs no mouse-reporting change.
	// All tracked modes use drag motion tracking (1000+1002): Nakata paints the
	// selection band and runs edge auto-scroll itself. Without 1002 the terminal
	// never reports motion while the button is held, which froze drag-scroll.
	const trackingDepth = (mode: MouseMode): "off" | "drag" =>
		mode === "off" ? "off" : "drag";
	const prevDepth = trackingDepth(previous);
	const nextDepth = trackingDepth(next);
	if (prevDepth !== nextDepth) {
		if (prevDepth !== "off") parts.push(DISABLE_TRACKING);
		if (nextDepth === "drag") parts.push(ENABLE_DRAG_TRACKING);
	}
	// Toggle the wheel->arrow remap so switching to `off` at runtime restores the
	// terminal's native scrollback, and switching away from `off` re-enables the
	// transcript wheel walk.
	if (altScrollActive && previous === "off" && next !== "off")
		parts.push(ENABLE_ALT_SCROLL);
	if (altScrollActive && previous !== "off" && next === "off")
		parts.push(DISABLE_ALT_SCROLL);
	return parts.join("");
}

/** Unconditional cleanup is intentional: a runtime /mouse transition may have
 * enabled tracking after boot, and disabling an already-disabled mode is safe. */
export function mouseExitSequence(): string {
	// DISABLE_TRACKING already resets 1000/1006 (and 1002), so it covers both the
	// full and click-only tracking depths. Unconditional cleanup is safe.
	return `\x1b[?25h${DISABLE_TRACKING}${DISABLE_ALT_SCROLL}\x1b[?1049l`;
}
