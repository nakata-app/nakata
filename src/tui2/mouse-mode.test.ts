import { expect, test } from "bun:test";
import {
	initialMouseMode,
	isAltScrollUnsupported,
	mouseEnterSequence,
	mouseExitSequence,
	mouseTransitionSequence,
	usesNakataSelection,
} from "./mouse-mode.ts";

// A non-Alacritty env so the default-arg tests below keep asserting 1007
// regardless of the terminal the suite actually runs in (CI may be Alacritty).
const ITERM: NodeJS.ProcessEnv = { TERM: "xterm-256color", TERM_PROGRAM: "iTerm.app" };
const ALACRITTY: NodeJS.ProcessEnv = { TERM: "alacritty" };

test("initial mouse mode honours env override then persisted setting", () => {
	expect(initialMouseMode(undefined, "full")).toBe("full");
	expect(initialMouseMode("off", "full")).toBe("off");
	expect(initialMouseMode("native", "full")).toBe("off");
	expect(initialMouseMode("true", "select")).toBe("full");
	expect(initialMouseMode(undefined, "select")).toBe("select");
	expect(initialMouseMode("copy", "select")).toBe("copy");
	expect(initialMouseMode(undefined, "copy")).toBe("copy");
});

test("select uses drag tracking so Nakata paints the selection band", () => {
	// Every tracked mode receives button-motion events (1002): Nakata owns the
	// drag highlight and edge auto-scroll. Click-only tracking (832dbd69) froze
	// drags — no motion ever arrived, so the view could not scroll while
	// selecting. Shift+drag still gives the terminal's native selection.
	const seq = mouseEnterSequence("select", ITERM);
	expect(seq).toContain("?1000h"); // press/release reporting
	expect(seq).toContain("?1006h"); // SGR extended coordinates
	expect(seq).toContain("?1002h"); // drag motion for the selection band + auto-scroll
	expect(seq).toContain("?1003h"); // any-motion pointer hover for messages, tabs & Wire triggers
	expect(seq).toContain("?1007h"); // wheel walks the transcript
});

test("every mode that reports mouse motion also consumes drags", () => {
	// The dead-end regression: a mode that enables mouse reporting (so the
	// terminal can no longer select natively) while the handler ignores drags
	// leaves the user unable to select OR copy anything. The enter sequence and
	// the handler flag must be derived from one predicate.
	for (const mode of ["select", "full", "copy", "off"] as const) {
		const reportsButtons = mouseEnterSequence(mode, ITERM).includes("?1000h");
		expect(usesNakataSelection(mode)).toBe(reportsButtons);
	}
	expect(usesNakataSelection("select")).toBe(true);
	expect(usesNakataSelection("copy")).toBe(true);
	expect(usesNakataSelection("off")).toBe(false);
});

test("select ↔ full ↔ copy share drag tracking, no reporting change", () => {
	// All tracked modes emit the same sequence now; switching among them is a no-op.
	expect(mouseTransitionSequence("select", "full", ITERM)).toBe("");
	expect(mouseTransitionSequence("full", "select", ITERM)).toBe("");
	expect(mouseTransitionSequence("copy", "select", ITERM)).toBe("");
	expect(mouseExitSequence()).toContain("?1000l");
	expect(mouseExitSequence()).toContain("?1006l");
	expect(mouseExitSequence()).toContain("?1003l");
	expect(mouseExitSequence()).toContain("?1049l");
});

test("off/select/full tracking transitions preserve each mode", () => {
	// Off is native; select/full/copy all track drags.
	expect(mouseTransitionSequence("off", "select", ITERM)).toContain("?1000h");
	expect(mouseTransitionSequence("off", "select", ITERM)).toContain("?1002h");
	expect(mouseTransitionSequence("select", "off", ITERM)).toContain("?1000l");
	expect(mouseTransitionSequence("full", "off", ITERM)).toContain("?1006l");
	expect(mouseEnterSequence("off", ITERM)).not.toContain("?1000h");
});

test("copy mode tracks drags and pointer hover while off stays native", () => {
	expect(mouseEnterSequence("copy", ITERM)).toContain("?1000h");
	expect(mouseEnterSequence("copy", ITERM)).toContain("?1002h");
	expect(mouseEnterSequence("copy", ITERM)).toContain("?1003h");
	expect(mouseEnterSequence("copy", ITERM)).toContain("?1006h");
	expect(mouseEnterSequence("copy", ITERM)).toContain("?1007h");
	expect(mouseEnterSequence("off", ITERM)).not.toContain("?1003h");
	// copy shares full tracking with select/full now, so switching among them
	// emits no reporting change; only entering/leaving off does.
	expect(mouseTransitionSequence("copy", "off", ITERM)).toContain("?1006l");
	expect(mouseTransitionSequence("full", "copy", ITERM)).toBe("");
	expect(mouseTransitionSequence("copy", "full", ITERM)).toBe("");
});

test("off mode is fully native: no wheel->arrow remap, restored when leaving", () => {
	// Entering off must NOT enable alt-scroll (1007), so the terminal keeps its
	// own scrollback and drag-selection.
	expect(mouseEnterSequence("off", ITERM)).not.toContain("?1007h");
	expect(mouseEnterSequence("select", ITERM)).toContain("?1007h");
	expect(mouseEnterSequence("full", ITERM)).toContain("?1007h");
	expect(mouseEnterSequence("copy", ITERM)).toContain("?1007h");
	// Runtime toggles restore/re-disable the wheel remap.
	expect(mouseTransitionSequence("select", "off", ITERM)).toContain("?1007l");
	expect(mouseTransitionSequence("off", "select", ITERM)).toContain("?1007h");
	expect(mouseTransitionSequence("full", "off", ITERM)).toContain("?1007l");
});

test("isAltScrollUnsupported detects Alacritty via TERM or TERM_PROGRAM", () => {
	expect(isAltScrollUnsupported({ TERM: "alacritty" })).toBe(true);
	expect(isAltScrollUnsupported({ TERM: "xterm-256color", TERM_PROGRAM: "Alacritty" })).toBe(true);
	expect(isAltScrollUnsupported(ITERM)).toBe(false);
	expect(isAltScrollUnsupported({ TERM: "xterm-kitty" })).toBe(false);
	expect(isAltScrollUnsupported({})).toBe(false);
});

test("Alacritty: enter never emits 1007 (no-op there) but keeps SGR tracking", () => {
	// Alacritty ignores DECSET 1007, so the wheel->arrow remap is dropped. The
	// SGR mouse reporting (1000+1006) plus motion tracking (1002) stays on so the
	// app-driven wheel scroll AND Nakata's own drag-selection band both work.
	const seq = mouseEnterSequence("select", ALACRITTY);
	expect(seq).not.toContain("?1007h");
	expect(seq).toContain("?1000h"); // wheel + click reporting still on
	expect(seq).toContain("?1006h"); // SGR coordinates still on
	expect(seq).toContain("?1002h"); // drag selection band + edge auto-scroll
	// full/copy also skip 1007 but keep drag tracking.
	expect(mouseEnterSequence("full", ALACRITTY)).not.toContain("?1007h");
	expect(mouseEnterSequence("full", ALACRITTY)).toContain("?1002h");
	expect(mouseEnterSequence("copy", ALACRITTY)).not.toContain("?1007h");
});

test("Alacritty: runtime mode transitions never toggle 1007", () => {
	// Since 1007 is never enabled on Alacritty, off<->select transitions must not
	// emit 1007h/1007l either. Full-tracking toggles (off boundary) are unaffected.
	expect(mouseTransitionSequence("select", "off", ALACRITTY)).not.toContain("?1007");
	expect(mouseTransitionSequence("off", "select", ALACRITTY)).not.toContain("?1007");
	expect(mouseTransitionSequence("full", "off", ALACRITTY)).not.toContain("?1007");
	// Entering a tracking mode from off enables full tracking; select<->full is now
	// a no-op (both full tracking).
	expect(mouseTransitionSequence("off", "select", ALACRITTY)).toContain("?1000h");
	expect(mouseTransitionSequence("off", "select", ALACRITTY)).toContain("?1002h");
	expect(mouseTransitionSequence("full", "select", ALACRITTY)).toBe("");
});
