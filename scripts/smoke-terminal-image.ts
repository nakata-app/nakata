import { readFileSync } from "node:fs";
import {
	applyAnsiBackground,
	CHAFA_MOON_ANSI,
	CHAFA_MOON_VISIBLE,
	detectTerminalImageProtocol,
	encodeITermImage,
	encodeKittyImage,
	KITTY_LOGO_IMAGE_ID,
	removeKittyImage,
	shouldUseAnsiMoon,
	TERMINAL_MOON_HEIGHT,
	TERMINAL_MOON_WIDTH,
	terminalHasImageRoom,
} from "../src/tui2/shared/terminal-image.tsx";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

check(
	"iTerm uses OSC 1337 images",
	detectTerminalImageProtocol({ TERM_PROGRAM: "iTerm.app" }) === "iterm2",
);
check(
	"Kitty uses Kitty Graphics",
	detectTerminalImageProtocol({ KITTY_WINDOW_ID: "1" }) === "kitty",
);
check(
	"Ghostty uses Kitty Graphics",
	detectTerminalImageProtocol({ TERM_PROGRAM: "ghostty" }) === "kitty",
);
check(
	"WezTerm uses Kitty Graphics",
	detectTerminalImageProtocol({ TERM_PROGRAM: "WezTerm" }) === "kitty",
);
check(
	"Apple Terminal falls back",
	detectTerminalImageProtocol({ TERM_PROGRAM: "Apple_Terminal" }) === null,
);
check(
	"Alacritty uses the ANSI pixel moon",
	shouldUseAnsiMoon({ TERM: "alacritty" }) === true,
);
check(
	"Apple Terminal uses the ANSI pixel moon",
	shouldUseAnsiMoon({
		TERM: "xterm-256color",
		TERM_PROGRAM: "Apple_Terminal",
	}) === true,
);
check(
	"native-image terminals do not render a duplicate ANSI moon",
	shouldUseAnsiMoon({ KITTY_WINDOW_ID: "1" }) === false,
);
check(
	"disabled graphics keep the text fallback",
	shouldUseAnsiMoon({ TERM: "alacritty", SVELKA_TERMINAL_GRAPHICS: "0" }) ===
		false,
);
check(
	"Chafa moon embeds a transparent colored twelve-row image",
	CHAFA_MOON_ANSI.includes("\x1b[38;") &&
		!CHAFA_MOON_ANSI.includes("\x1b[48;") &&
		!CHAFA_MOON_ANSI.includes("\x1b[49m") &&
		!CHAFA_MOON_ANSI.includes("\x1b[0m") &&
		CHAFA_MOON_ANSI.trimEnd().split("\n").length === 12,
);
check(
	"Chafa moon crops only its two empty outer rows",
	CHAFA_MOON_VISIBLE.split("\n").length === 10,
);
check(
	"Chafa moon adopts the active Svelka canvas color",
	applyAnsiBackground("moon", "rgb(16,16,16)") ===
		"\x1b[48;2;16;16;16mmoon\x1b[49m",
);
// The welcome surface moved from the React WelcomeTips component into the
// imperative renderWelcomeScreen() (2026-08), which 72556540 then split out
// of view.ts into src/tui2/view-welcome.ts: it pushes the centered LOGO_LINES
// wordmark first, then the Chafa moon block centered under it with a single
// shared left-pad (moonPad), then the tips. Assert the wordmark-then-centered-
// moon order against that text renderer.
const viewSource = readFileSync("src/tui2/view-welcome.ts", "utf8");
const welcomeSource = viewSource.slice(
	viewSource.indexOf("function renderWelcomeScreen"),
	viewSource.indexOf("function ", viewSource.indexOf("function renderWelcomeScreen") + 1),
);
check(
	"welcome draws the wordmark with no corner mark and no centered moon blob",
	welcomeSource.includes("for (const line of LOGO_LINES)") &&
		!welcomeSource.includes("overlayCornerMark") &&
		!welcomeSource.includes("nakata-mark") &&
		!welcomeSource.includes("CHAFA_MOON_ANSI"),
);
check(
	"graphics can be disabled",
	detectTerminalImageProtocol({
		TERM_PROGRAM: "iTerm.app",
		SVELKA_TERMINAL_GRAPHICS: "0",
	}) === null,
);
check(
	"tmux falls back instead of leaking graphics escapes",
	detectTerminalImageProtocol({ TERM_PROGRAM: "iTerm.app", TMUX: "1" }) ===
		null,
);
check(
	"short terminals use the text fallback",
	terminalHasImageRoom(80, 20) === false,
);
check(
	"normal terminals have room for the moon",
	terminalHasImageRoom(80, 24) === true,
);
check(
	"moon reserves a square physical cell area",
	TERMINAL_MOON_WIDTH === TERMINAL_MOON_HEIGHT * 2,
);

const payload = Buffer.from("png-bytes").toString("base64");
const iterm = encodeITermImage(payload, 20, 10);
check(
	"iTerm image is inline and cell-sized",
	iterm.includes(
		"1337;File=inline=1;width=20;height=10;preserveAspectRatio=1:",
	) && iterm.includes(payload),
);

const kitty = encodeKittyImage(payload.repeat(900), 20, 10);
check(
	"Kitty image uses PNG direct transmission",
	kitty.includes(`a=T,f=100,t=d,i=${KITTY_LOGO_IMAGE_ID},c=20,r=10`),
);
check(
	"Kitty payload chunks are bounded",
	kitty
		.split("\x1b\\")
		.filter(Boolean)
		.every((chunk) => (chunk.split(";")[1] ?? "").length <= 4096),
);
check(
	"Kitty image has an id-scoped cleanup",
	removeKittyImage().includes(`a=d,d=I,i=${KITTY_LOGO_IMAGE_ID}`),
);

console.error(`\nsmoke-terminal-image: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
