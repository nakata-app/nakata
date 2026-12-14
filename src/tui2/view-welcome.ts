// Empty-screen welcome surfaces: the default logo/moon/kitty screen and the
// themed eva, sailor and pikachu variants. Split out of view.ts; renderView
// still decides which one to show.

import { ansiVisibleWidth } from "./markdown.ts";
import { PIKACHU_CHAFA_ANSI } from "./shared/assets/pikachu-chafa.ts";
import { REI_CHAFA_ANSI } from "./shared/assets/rei-chafa.ts";
import { kittyLines, kittyMoodFor, kittyStyleFor, MASCOT_COLOR } from "./shared/kitty.ts";
import { catMascotEnabled } from "./shared/mascot-mode.ts";
import { paint, paintBold, RESET } from "./shared/paint.ts";
import { PILOT_HEIGHT, PILOT_WIDTH, pilotLines } from "./shared/pilot.ts";
import { applyAnsiBackground } from "./shared/terminal-image.tsx";
import type { Theme } from "./shared/theme.ts";
import { colorToAnsi } from "./shared/theme.ts";
import { pikachuHpBar } from "./view-bars.ts";
import { renderBorderBox, truncateAnsi } from "./view-chrome.ts";
import type { WelcomeSessionCard } from "./view-state.ts";

export const LOGO_LINES = [
	"█▄ █ ▄▀▄ █▄▀ ▄▀▄ ▀█▀ ▄▀▄",
	"█ ▀█ █▀█ █ █ █▀█  █  █▀█",
	"▀  ▀ ▀ ▀ ▀ ▀ ▀ ▀  ▀  ▀ ▀",
];

// Fixed gray: the banner ("NAKATA" ASCII) stays the same gray tone in every
// theme. It does not depend on theme.header; on colored themes the logo color
// does not change.
const LOGO_COLOR = "rgb(180,180,180)";

const WELCOME_MAX_SESSIONS = 3;

/** Center an ANSI-styled line within a terminal width. */
function centerAnsi(line: string, width: number): string {
	const clipped = truncateAnsi(line, Math.max(0, width));
	const pad = Math.max(0, Math.floor((width - ansiVisibleWidth(clipped)) / 2));
	return `${" ".repeat(pad)}${clipped}`;
}

/** Center the fixed mascot canvas without cancelling its small movements. */
export function renderKitty(animationTimeMs: number, width: number, _theme: Theme): string[] {
	return kittyLines(kittyMoodFor(animationTimeMs), animationTimeMs, kittyStyleFor(animationTimeMs))
		.map(line => centerAnsi(paint(line, MASCOT_COLOR), width));
}

/** Permission hint, truncated so it never wraps on narrow terminals. */
function permHintLine(width: number, theme: Theme): string {
	const permHint = "shift+tab: permission mode (default → accept edits → plan → auto → bypass)";
	return centerAnsi(
		paint(permHint.length > width - 4 ? `${permHint.slice(0, Math.max(0, width - 7))}…` : permHint, theme.system),
		width,
	);
}

/** Recent-session cards box, appended after the main welcome block. */
function recentSessionLines(recentSessions: WelcomeSessionCard[] | undefined, width: number, theme: Theme): string[] {
	if (!recentSessions || recentSessions.length === 0) return [];
	const cards = recentSessions
		.slice(0, WELCOME_MAX_SESSIONS)
		.map((c) => {
			const num = c.seq != null ? `#${c.seq}` : ">";
			const maxTitle = Math.max(6, width - 10);
			const title = c.title.length > maxTitle ? `${c.title.slice(0, maxTitle - 3)}...` : c.title;
			return `${paint(num.padEnd(5), theme.header)}${paintBold(title, theme.assistant)}`;
		});
	const desiredContentWidth = Math.max(
		...cards.map((l) => ansiVisibleWidth(l)),
		ansiVisibleWidth(paint("Recent sessions · type # to resume, /sessions for picker", theme.header)),
	);
	const contentWidth = Math.min(Math.max(1, width - 4), desiredContentWidth);
	const boxWidth = contentWidth + 4;
	const indent = Math.max(0, Math.floor((width - boxWidth) / 2));
	const inner = [
		centerAnsi(paint("Recent sessions · type # to resume, /sessions for picker", theme.header), contentWidth),
		"",
		...cards,
	];
	return ["", ...renderBorderBox(inner, boxWidth, theme, { indent, borderColor: theme.markdown.border })];
}

// Hero layout: the animated pilot on the left, wordmark and status text on the
// right. It needs a wide terminal (the text column must fit beside the 30-cell
// figure) and enough rows for the figure, the permission hint and the cards;
// otherwise the compact layout below is used. SVELKA_WELCOME_HERO=0 opts out
// (e.g. for terminals that do not render truecolor block art reliably).
const HERO_GAP = 4;
const HERO_MIN_WIDTH = 80;

function heroFits(
	width: number,
	recentSessions: WelcomeSessionCard[] | undefined,
	availableHeight: number | undefined,
): boolean {
	if (/^(0|false|off|no)$/i.test(process.env.SVELKA_WELCOME_HERO ?? "")) return false;
	if (width < HERO_MIN_WIDTH) return false;
	if (availableHeight === undefined) return true;
	const cards = recentSessions && recentSessions.length > 0 ? 5 + Math.min(recentSessions.length, WELCOME_MAX_SESSIONS) : 0;
	return availableHeight >= PILOT_HEIGHT + 2 + cards;
}

/** Clip plain text to `max` cells, marking the cut with an ellipsis. */
function fitText(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

function heroBlockLines(
	width: number,
	theme: Theme,
	modelName: string,
	cwd: string,
	welcomeTip: string | undefined,
	animationTimeMs: number,
): string[] {
	const hero = pilotLines(animationTimeMs);
	const textMax = Math.max(24, width - PILOT_WIDTH - HERO_GAP - 4);
	const tip = welcomeTip ? `Type a message to start · ${welcomeTip}` : "Type a message to start · /help for commands";
	const right = [
		...LOGO_LINES.map((line) => paintBold(line, LOGO_COLOR)),
		"",
		paint(fitText(`nakata ${modelName || "model"} · ${cwd}`, textMax), theme.system),
		"",
		paint(fitText(tip, textMax), theme.system),
	];
	const rightWidth = Math.max(...right.map((l) => ansiVisibleWidth(l)));
	const left = Math.max(0, Math.floor((width - (PILOT_WIDTH + HERO_GAP + rightWidth)) / 2));
	const top = Math.max(0, Math.floor((hero.length - right.length) / 2));
	return hero.map((line, i) => `${" ".repeat(left)}${line}${" ".repeat(HERO_GAP)}${right[i - top] ?? ""}`);
}

/**
 * Empty-screen welcome: text header + tips + recent session cards. Mirrors the
 * React TUI's WelcomeTips surface so tui2 starts with the same personality
 * instead of a bare transcript. Wide terminals get the animated hero layout
 * (heroFits); narrow or short ones get the compact text layout (the kitty is
 * only drawn when SVELKA_MASCOT=cat, see shared/mascot-mode.ts).
 */
export function renderWelcomeScreen(
	recentSessions: WelcomeSessionCard[] | undefined,
	width: number,
	theme: Theme,
	modelName: string,
	cwd: string,
	welcomeTip?: string,
	animationTimeMs: number = 0,
	availableHeight?: number,
): string[] {
	if (heroFits(width, recentSessions, availableHeight)) {
		return [
			...heroBlockLines(width, theme, modelName, cwd, welcomeTip, animationTimeMs),
			"",
			permHintLine(width, theme),
			...recentSessionLines(recentSessions, width, theme),
		];
	}
	const out: string[] = [];
	for (const line of LOGO_LINES) {
		out.push(centerAnsi(paintBold(line, LOGO_COLOR), width));
	}
	// Mimikli kitty: logo yazisinin altinda yasayan minik refakatci. Goz kirpar,
	// ruh hali dakikada yavasca doner (sakin, merakli, mutlu, uykulu).
	out.push("");
	if (catMascotEnabled()) {
		out.push(...renderKitty(animationTimeMs, width, theme));
		out.push("");
	}
	out.push(centerAnsi(paint(`nakata ${modelName || "model"} · ${cwd}`, theme.system), width));
	out.push("");
	out.push(
		centerAnsi(
			paint(
				welcomeTip ? `Type a message to start · ${welcomeTip}` : "Type a message to start · /help for commands",
				theme.system,
			),
			width,
		),
	);
	out.push(permHintLine(width, theme));
	out.push(...recentSessionLines(recentSessions, width, theme));
	return out;
}

// Braille dot bitmap: 4 rows x 2 cols -> unicode (eva-tui-demo.py port).
const BRAILLE_BITS = [[0x01, 0x08], [0x02, 0x10], [0x04, 0x20], [0x40, 0x80]];

/** Dönen MAGI çemberi: braille pixel canvas'ına iki daire çizer (biri kesikli).
 * Demo'daki magi_ring() birebir portu — NERV HUD'un imza görseli. */
function magiRing(radiusCells: number, phase: number): string[] {
	const pw = radiusCells * 4;
	const ph = 16;
	const px: boolean[][] = Array.from({ length: ph }, () => new Array<boolean>(pw).fill(false));
	const cx = pw / 2;
	const cy = ph / 2;
	for (let step = 0; step < 240; step++) {
		const a = phase + (step * Math.PI) / 120;
		for (const [r, dash] of [[radiusCells * 1.8, false], [radiusCells * 1.15, true]] as const) {
			if (dash && Math.floor(step / 8) % 2) continue;
			const x = cx + r * Math.cos(a);
			const y = cy + r * Math.sin(a) * 0.55; // hücre en/boy oranı düzeltme
			const xi = Math.floor(x);
			const yi = Math.floor(y);
			if (xi >= 0 && xi < pw && yi >= 0 && yi < ph) px[yi][xi] = true;
		}
	}
	const out: string[] = [];
	for (let by = 0; by < ph; by += 4) {
		let row = "";
		for (let bx = 0; bx < pw; bx += 2) {
			let v = 0;
			for (let dy = 0; dy < 4; dy++) {
				for (let dx = 0; dx < 2; dx++) {
					const yy = by + dy;
					const xx = bx + dx;
					if (yy < ph && xx < pw && px[yy][xx]) v |= BRAILLE_BITS[dy][dx];
				}
			}
			row += String.fromCodePoint(0x2800 + v);
		}
		out.push(row);
	}
	return out;
}

/** NERV hazard chevron: ikonik çapraz uyarı şeridi (◢◣ tekrarı). `shift`
 * deseni bir hücre kaydırır; v1 shift=0 ile statik kalır, v2 şeridi akıtır. */
function evaHazardChevron(width: number, color: string, shift: number = 0): string {
	const unit = shift % 2 === 0 ? "◢◣" : "◣◢";
	const count = Math.ceil(width / 2);
	return paint(unit.repeat(count).slice(0, width), color);
}

/** v2 CRT scanline: NERV monitörünün yatay tarama şeridi, zamanla sağa
 * kayar. v1'in statik hex grid satırının aynı satır bütçesinde karşılığı
 * (welcome yüksekliği artmaz). */
function evaScanline(width: number, color: string, animationTimeMs: number): string {
	const w = Math.max(6, Math.min(width, 40));
	const body = "▒▓█▓▒";
	const pos = Math.floor(Math.max(0, animationTimeMs) / 120) % (w - body.length);
	return paint(`${body}${" ".repeat(pos)}`.padEnd(w, "·").slice(0, w), color);
}

/** v2 sync telemetrisi: 84.5–99.5 arasında nefes alan yüzde. Deterministik
 * (aynı time → aynı çıktı), böylece test edilebilir. */
function evaSyncPercent(animationTimeMs: number): string {
	const value = 92 + 7.5 * Math.sin((Math.max(0, animationTimeMs) / 1000) * 1.3);
	return value.toFixed(1);
}

/** NERV hex grid: altıgen zemin deseni (⬡ tekrarı). */
function evaHexGrid(width: number, color: string): string {
	const unit = "⬡ ";
	const count = Math.ceil(width / 2);
	return paint(unit.repeat(count).slice(0, width), color);
}

/** NERV targeting reticle: köşe braketleri + merkez artı işareti. */
function evaReticle(width: number, color: string): string[] {
	const w = Math.max(5, Math.min(width, 24));
	const inner = w - 2;
	const mid = Math.floor(inner / 2);
	const top = `┌${"─".repeat(inner)}┐`;
	const cross = `${" ".repeat(mid)}╋${" ".repeat(inner - mid - 1)}`;
	const bottom = `└${"─".repeat(inner)}┘`;
	return [top, cross, bottom].map((l) => paint(l, color));
}

/** Ters renkli WARNING bandı (demo: bg(160,10,10)+fg(255,255,255), blink'te
 * kırmızı ▲ şeridine döner). */
function evaWarningBand(width: number, blink: boolean): string {
	// Evangelion lore: "Pattern Blue" = Angel tespiti (mavi desen), "A.T. Field"
	// = Absolute Terror Field. "A.T. Field expansion" diye bir alarm yoktur;
	// Angel tespit edildiğinde NERV "PATTERN BLUE — ANGEL DETECTED" der.
	const w = "  ▲▲ WARNING ▲▲  PATTERN BLUE — ANGEL DETECTED  ▲▲ WARNING ▲▲  ";
	if (blink) {
		const band = w.padEnd(width).slice(0, width);
		return `${colorToAnsi("rgb(160,10,10)", true)}${colorToAnsi("rgb(255,255,255)")}${band}${RESET}`;
	}
	const alt = "▲ ".repeat(Math.ceil(width / 2)).slice(0, width);
	return `${colorToAnsi("rgb(255,40,40)")}${alt}${RESET}`;
}

/** Eva temasında welcome ekranı: demo'nun frame() yapısını birebir taşır —
 * ters başlık bandı, dönen MAGI çemberi, WARNING bandı. Logo/moon yerine geçer. */
export function renderEvaWelcome(
	width: number,
	theme: Theme,
	modelName: string,
	cwd: string,
	welcomeTip: string | undefined,
	animationTimeMs: number,
): string[] {
	// Eva OP: aynı "eva" presentation'ını paylaşır ama welcome'u ayrıdır
	// (akan log crawl + WARNING + beyaz model ismi). eva/eva-v2 gövdesine
	// dokunmadan erken dallanır.
	if (theme.name === "eva-op") {
		return renderEvaOpWelcome(width, theme, modelName, cwd, welcomeTip, animationTimeMs);
	}
	const out: string[] = [];
	// v2 aynı NERV HUD iskeletini kullanır ama hareket eder: hazard şeridi
	// kayar, CRT scanline akar, MAGI halkası ters yönde döner, sync yüzdesi
	// nefes alır. Satır sayısı v1 ile birebir aynıdır (taşma yok).
	const v2 = theme.name === "eva-v2";
	// 1) Ters renkli başlık bandı (demo: bg(180,60,0) + fg(255,220,160)).
	const title = "  NERV — MAGI SYSTEM  //  TOKYO-3  ";
	const pad = Math.max(0, Math.floor((width - title.length) / 2));
	out.push(
		`${" ".repeat(pad)}${colorToAnsi("rgb(180,60,0)", true)}${colorToAnsi("rgb(255,220,160)")}${title}${RESET}`,
	);
	// 1b) Hazard chevron ayracı (başlığın hemen altında ince uyarı şeridi).
	out.push(
		evaHazardChevron(
			width,
			theme.toolMeta ?? theme.header,
			v2 ? Math.floor(Math.max(0, animationTimeMs) / 150) : 0,
		),
	);
	out.push("");
	// 2) Chafa-rendered Rei Ayanami figure (embedded ANSI, no runtime chafa dep),
	// same pattern as the pikachu face: theme screen background, centered.
	const reiLines = applyAnsiBackground(
		REI_CHAFA_ANSI.trimEnd().split("\n").join("\n"),
		theme.screenBg,
	).split("\n");
	for (const line of reiLines) {
		out.push(centerAnsi(line, width));
	}
	out.push("");
	// 2a) Dönen MAGI çemberi (braille, animasyonlu; isimsiz tek halka).
	const phase = (animationTimeMs / 1000) * 0.8;
	for (const line of magiRing(12, v2 ? -phase : phase)) {
		out.push(centerAnsi(paint(line, theme.header), width));
	}
	// 2b) Targeting reticle (çemberin altında nişangah).
	for (const line of evaReticle(width, theme.toolMeta ?? theme.header)) {
		out.push(centerAnsi(line, width));
	}
	// 2c) v1: hex grid zemini (altıgen desen). v2: aynı satırda CRT scanline.
	out.push(
		centerAnsi(
			v2
				? evaScanline(Math.min(width, 40), theme.toolDiffContext ?? theme.system, animationTimeMs)
				: evaHexGrid(Math.min(width, 40), theme.toolDiffContext ?? theme.system),
			width,
		),
	);
	out.push("");
	// 2d) Evangelion visual language: unit designation + neural link status.
	// LCL pressurized / A.T. Field standby / Sync rate nominal — NERV launch bay lexicon.
	out.push(centerAnsi(paint("EVANGELION UNIT-01  ·  TEST TYPE  //  NEURAL LINK: CONNECTED", theme.toolTarget ?? theme.header), width));
	out.push(
		centerAnsi(
			paint(
				v2
					? `LCL PRESSURIZED  //  A.T. FIELD STANDBY  //  SYNC RATE ${evaSyncPercent(animationTimeMs)}% NOMINAL`
					: "LCL PRESSURIZED  //  A.T. FIELD STANDBY  //  SYNC RATE NOMINAL",
				theme.toolMeta ?? theme.system,
			),
			width,
		),
	);
	out.push("");
	// 3) WARNING bandı (blink).
	out.push(evaWarningBand(width, Math.floor(animationTimeMs / 500) % 2 === 0));
	out.push("");
	out.push(centerAnsi(paint(`nakata ${modelName || "model"} · ${cwd}`, theme.system), width));
	out.push("");
	out.push(
		centerAnsi(
			paint(
				welcomeTip ? `Type a message to start · ${welcomeTip}` : "Type a message to start · /help for commands",
				theme.system,
			),
			width,
		),
	);
	return out;
}

/** Eva OP welcome (序 · オープニング): akan NERV log crawl + WARNING bandı +
 *  序 başlık + BEYAZ model ismi + hazard footer. eva'nın Rei/MAGI welcome'ından
 *  ayrı; kırmızı-baskın OP/alarm kimliğini taşır. Deterministik: aynı
 *  animationTimeMs → aynı kare; crawl penceresi zamanla yukarı kayar. */
function renderEvaOpWelcome(
	width: number,
	theme: Theme,
	modelName: string,
	cwd: string,
	welcomeTip: string | undefined,
	animationTimeMs: number,
): string[] {
	const out: string[] = [];
	const red = theme.toolError; // A.T. Field kırmızısı
	const dim = theme.toolMeta ?? theme.system;
	const white = "rgb(242,238,238)";
	const ok = theme.toolOk;
	const t = Math.max(0, animationTimeMs);
	// 1) WARNING bandı (blink) — eva ile aynı imza şerit, kırmızı/beyaz.
	out.push(evaWarningBand(width, Math.floor(t / 500) % 2 === 0));
	out.push("");
	// 2) Sert başlık kartı: 序 (kırmızı) + alarm alt başlığı (beyaz).
	out.push(centerAnsi(paintBold("序  PROLOGUE", red), width));
	out.push(centerAnsi(paintBold("緊急 EMERGENCY · NERV TOKYO-3", white), width));
	out.push("");
	// 3) Akan NERV log crawl (OP'nin dönen logları): sabit 6 satırlık pencere,
	// zamanla yukarı kayar. Model ismi BEYAZ/bold satır olarak geçer.
	const log = [
		paint("序 PROLOGUE", red),
		`${paint("NERV ", white)}${paint("⌖ TOKYO-3", dim)}`,
		paint("EVANGELION UNIT-01 · TEST TYPE", dim),
		`${paint("MAGI ", red)}${paint("◉ ◉ ◉", white)}`,
		`${paint("model ", dim)}${paintBold(modelName || "model", white)}`,
		`${paint("A.T. FIELD ── ", dim)}${paint("STANDBY", ok)}`,
		paint("PATTERN BLUE — ANGEL DETECTED", red),
		paint("LCL PRESSURIZED · NEURAL LINK CONNECTED", dim),
		paint("CODE : 601 · 作戦 発動", red),
		paint("SYNC RATE NOMINAL", dim),
	];
	const rows = 6;
	const off = Math.floor(t / 420) % log.length;
	for (let i = 0; i < rows; i++) {
		out.push(centerAnsi(log[(off + i) % log.length]!, width));
	}
	out.push("");
	// 4) Model ismi BEYAZ + cwd.
	out.push(
		centerAnsi(
			`${paint("nakata ", dim)}${paintBold(modelName || "model", white)}${paint(` · ${cwd}`, dim)}`,
			width,
		),
	);
	out.push("");
	// 5) Hazard footer: kırmızı zemin üzerine siyah çapraz desen (hazardStripe ile aynı hücre).
	out.push(`${colorToAnsi(red, true)}${colorToAnsi("rgb(0,0,0)")}${"▚".repeat(Math.max(1, width))}${RESET}`);
	out.push("");
	// 6) Başlat ipucu.
	out.push(
		centerAnsi(
			paint(
				welcomeTip ? `Type a message to start · ${welcomeTip}` : "Type a message to start · /help for commands",
				dim,
			),
			width,
		),
	);
	return out;
}

/** Sailor temasında hilal: braille canvas'a dolu daire çizer, sağa kaymış iç
 * daireyi çıkarır → belirgin hilal. Sailor Moon'un imza hilali, isimsiz. */
function sailorCrescent(radiusCells: number): string[] {
	const pw = radiusCells * 4;
	const ph = 16;
	const px: boolean[][] = Array.from({ length: ph }, () => new Array<boolean>(pw).fill(false));
	const cx = pw / 2;
	const cy = ph / 2;
	const rx = radiusCells * 1.8;
	const ry = rx * 0.55; // hücre en/boy oranı düzeltme
	// Dolu dış daire (hilalin aydınlık yüzü).
	for (let y = 0; y < ph; y++) {
		for (let x = 0; x < pw; x++) {
			const dx = (x - cx) / rx;
			const dy = (y - cy) / ry;
			if (dx * dx + dy * dy <= 1) px[y][x] = true;
		}
	}
	// Sağa kaymış iç daireyi çıkar → hilal (ayın karanlık yüzü).
	const cx2 = cx + radiusCells * 0.6;
	for (let y = 0; y < ph; y++) {
		for (let x = 0; x < pw; x++) {
			const dx = (x - cx2) / (rx * 0.8);
			const dy = (y - cy) / (ry * 0.8);
			if (dx * dx + dy * dy <= 1) px[y][x] = false;
		}
	}
	const out: string[] = [];
	for (let by = 0; by < ph; by += 4) {
		let row = "";
		for (let bx = 0; bx < pw; bx += 2) {
			let v = 0;
			for (let dy = 0; dy < 4; dy++) {
				for (let dx = 0; dx < 2; dx++) {
					const yy = by + dy;
					const xx = bx + dx;
					if (yy < ph && xx < pw && px[yy][xx]) v |= BRAILLE_BITS[dy][dx];
				}
			}
			row += String.fromCodePoint(0x2800 + v);
		}
		out.push(row);
	}
	return out;
}

/** Sailor temasında welcome ekranı: hilal + sparkle motifli. Sailor Moon'un
 * imza hilali (☾) ve yıldız kıvılcımı (✦) taşır; karakter ismi yok. */
export function renderSailorWelcome(
	width: number,
	theme: Theme,
	modelName: string,
	cwd: string,
	welcomeTip: string | undefined,
): string[] {
	const out: string[] = [];
	// 1) Ters renkli başlık bandı: hilal + moonlight (gece indigo zemin, altın yazı).
	const title = "  ☾ MOONLIGHT PRISM  //  NIGHT SKY  ";
	const pad = Math.max(0, Math.floor((width - title.length) / 2));
	out.push(
		`${" ".repeat(pad)}${colorToAnsi("rgb(40,28,52)", true)}${colorToAnsi("rgb(255,205,110)")}${title}${RESET}`,
	);
	// 1b) Sparkle ayracı (başlığın hemen altında ince kıvılcım şeridi).
	out.push(centerAnsi(paint("✦ ".repeat(Math.ceil(width / 2)).slice(0, width), theme.toolTarget), width));
	out.push("");
	// 2) Hilal (braille, statik; ayın karanlık yüzü sağa bakar).
	for (const line of sailorCrescent(12)) {
		out.push(centerAnsi(paint(line, theme.header), width));
	}
	out.push("");
	// 3) Sparkle bandı (hilalin altında üç kıvılcım).
	out.push(centerAnsi(paint("✦ ✦ ✦", theme.toolTarget), width));
	out.push("");
	out.push(centerAnsi(paint(`nakata ${modelName || "model"} · ${cwd}`, theme.system), width));
	out.push("");
	out.push(
		centerAnsi(
			paint(
				welcomeTip ? `Type a message to start · ${welcomeTip}` : "Type a message to start · /help for commands",
				theme.system,
			),
			width,
		),
	);
	// Bol seçenekli alt bölüm: kısayollar + komut ipuçları. Sailor temasına özgü
	// olarak hilal/sparkle motifinin altına, kullanıcının ilk adımı seçmesine
	// yardımcı olacak komut listesi eklenir (standart welcome'daki permission
	// hint + recent sessions paritesi).
	const permHint = "shift+tab: permission mode (default → accept edits → plan → auto → bypass)";
	const permHintPainted = paint(
		permHint.length > width - 4 ? `${permHint.slice(0, Math.max(0, width - 7))}…` : permHint,
		theme.system,
	);
	out.push(centerAnsi(permHintPainted, width));
	out.push("");
	const commandHints = "/help · /model · /theme · /sessions · /goal · /status";
	out.push(centerAnsi(paint(commandHints, theme.toolTarget), width));
	return out;
}

/** Pikachu bolt divider: 4 glyph cycle rotated by frame, full width. */
function pikachuBoltDivider(width: number, frame: number): string {
	const glyphs = ["⚡", "ϟ", "✦", "✧"];
	let s = "";
	for (let i = 0; i < width; i++) s += glyphs[(i + frame) % glyphs.length]!;
	return s;
}

/** Pikachu welcome: volt title band, blinking face, bolt divider, HP gauge.
 *  Face blinks every 3s, sparks rotate each 300ms tick, wild line pulses
 *  every 500ms. No character lore beyond the electric mouse motif. */
export function renderPikachuWelcome(
	width: number,
	theme: Theme,
	modelName: string,
	cwd: string,
	welcomeTip: string | undefined,
	animationTimeMs: number,
): string[] {
	const out: string[] = [];
	const yellow = theme.header;
	const red = theme.toolError;
	const brown = theme.toolMeta ?? theme.system;
	const frame = Math.floor(Math.max(0, animationTimeMs) / 300) % 4;
	const blinkWild = Math.floor(Math.max(0, animationTimeMs) / 500) % 2 === 0;
	// 1) Inverse title band: volt yellow ground, near black text.
	const title = "  ⚡ PIKACHU VOLT  //  PALLET TOWN  ";
	const pad = Math.max(0, Math.floor((width - title.length) / 2));
	out.push(
		`${" ".repeat(pad)}${colorToAnsi("rgb(255,203,5)", true)}${colorToAnsi("rgb(20,20,20)")}${title}${RESET}`,
	);
	// 1b) Bolt divider, scrolling with the animation frame.
	out.push(centerAnsi(paint(pikachuBoltDivider(Math.min(width, 60), frame), yellow), width));
	out.push("");
	// 2) Face. Ears tipped brown, cheeks red, eyes blink.
	const sparkL = ["⚡", "ϟ", "✦", "✧"][frame]!;
	const sparkR = ["⚡", "ϟ", "✦", "✧"][(frame + 2) % 4]!;
	// Real chafa-rendered Pikachu face (embedded ANSI, no runtime chafa dep).
	// Same pattern as the moon: apply the theme screen background so the
	// colored glyphs sit on the screen color, then center each line.
	const faceLines = applyAnsiBackground(
		PIKACHU_CHAFA_ANSI.trimEnd().split("\n").join("\n"),
		theme.screenBg,
	).split("\n");
	for (const line of faceLines) {
		out.push(centerAnsi(`${paint(sparkL, yellow)}  ${line}  ${paint(sparkR, red)}`, width));
	}
	out.push("");
	// 2b) Identity + ability line, Pokemon lexicon.
	out.push(centerAnsi(paint("PIKACHU LV25 · ELECTRIC // STATIC ABILITY", theme.toolTarget ?? yellow), width));
	out.push(centerAnsi(paint("THUNDERSHOCK READY // TAIL WHIP STANDBY", brown), width));
	out.push("");
	// 2c) HP gauge + wild encounter pulse.
	out.push(centerAnsi(pikachuHpBar(82, Math.min(24, Math.max(8, width - 20)), theme), width));
	out.push(centerAnsi(paint(blinkWild ? "Wild PIKACHU appeared!" : "Wild PIKACHU appeared.", blinkWild ? yellow : theme.system), width));
	out.push("");
	out.push(centerAnsi(paint(`nakata ${modelName || "model"} · ${cwd}`, theme.system), width));
	out.push("");
	out.push(
		centerAnsi(
			paint(
				welcomeTip ? `Type a message to start · ${welcomeTip}` : "Type a message to start · /help for commands",
				theme.system,
			),
			width,
		),
	);
	const permHint = "shift+tab: permission mode (default → accept edits → plan → auto → bypass)";
	const permHintPainted = paint(
		permHint.length > width - 4 ? `${permHint.slice(0, Math.max(0, width - 7))}…` : permHint,
		theme.system,
	);
	out.push(centerAnsi(permHintPainted, width));
	out.push("");
	const commandHints = "/help · /model · /theme · /sessions · /goal · /status";
	out.push(centerAnsi(paint(commandHints, theme.toolTarget), width));
	return out;
}

/** Collapse $HOME prefix for compact workspace subtitles. */
function compactWelcomeCwd(cwd: string): string {
	const home = process.env.HOME;
	if (!home || !cwd) return cwd || "~";
	if (cwd === home) return "~";
	return cwd.startsWith(`${home}/`) ? `~/${cwd.slice(home.length + 1)}` : cwd;
}

/** 013 · Precision Ledger welcome surface: two-tone wordmark, hairline-ruled
 *  workspace metadata, aligned `#seq` recent session rows, and calm keybind
 *  footer. Width-safe down to narrow terminals (`width >= 24`). */
export function renderLedgerWelcome(
	recentSessions: WelcomeSessionCard[] | undefined,
	width: number,
	theme: Theme,
	modelName: string,
	cwd: string,
	welcomeTip?: string,
): string[] {
	const safeWidth = Math.max(1, width);
	const ruleColor = theme.hairline ?? theme.markdown.border;
	const accent = theme.userRail ?? theme.header;
	const muted = theme.composerHint ?? theme.system;
	const out: string[] = [];

	// Two-tone NAKATA block logo when wide enough; compact bold wordmark otherwise.
	if (safeWidth >= 28) {
		for (const rawLine of LOGO_LINES) {
			const chars = Array.from(rawLine);
			const head = chars.slice(0, 4).join("");
			const tail = chars.slice(4).join("");
			const styled = `${paintBold(head, accent)}${paintBold(tail, theme.user)}`;
			out.push(centerAnsi(styled, safeWidth));
		}
	} else {
		out.push(centerAnsi(`${paintBold("N", accent)}${paintBold("AKATA", theme.user)}`, safeWidth));
	}

	out.push("");
	const shortCwd = compactWelcomeCwd(cwd);
	const subtitle =
		safeWidth >= 48
			? `${paint("Precision Ledger", accent)}  ${paint("·", muted)}  ${paint(modelName || "model", theme.assistant)}  ${paint("·", muted)}  ${paint(shortCwd, theme.toolTarget)}`
			: `${paint("Precision Ledger", accent)} ${paint("·", muted)} ${paint(modelName || "model", theme.assistant)}`;
	out.push(centerAnsi(truncateAnsi(subtitle, safeWidth), safeWidth));
	if (safeWidth < 48 && shortCwd) {
		out.push(centerAnsi(truncateAnsi(paint(shortCwd, theme.toolTarget), safeWidth), safeWidth));
	}

	const blockWidth = Math.min(68, Math.max(16, safeWidth - 4));
	const padLeft = " ".repeat(Math.max(0, Math.floor((safeWidth - blockWidth) / 2)));
	const hairline = `${padLeft}${paint("─".repeat(blockWidth), ruleColor)}`;
	out.push("");
	out.push(hairline);

	const sessions = recentSessions?.slice(0, 3) ?? [];
	if (sessions.length > 0) {
		out.push(
			`${padLeft}${paint("RECENT SESSIONS", muted)}`,
		);
		for (let i = 0; i < sessions.length; i++) {
			const session = sessions[i]!;
			const tag = `#${session.seq ?? i + 1}`;
			const idTag = session.id ? session.id.slice(0, 8) : "";
			const reserved = tag.length + 2 + (idTag ? idTag.length + 2 : 0);
			const titleBudget = Math.max(8, blockWidth - reserved);
			const title = truncateAnsi(session.title.replace(/\s+/g, " ").trim() || "(untitled)", titleBudget);
			const leftPart = `${paintBold(tag, accent)}  ${paint(title, theme.assistant)}`;
			const leftWidth = ansiVisibleWidth(leftPart);
			const gap = Math.max(1, blockWidth - leftWidth - idTag.length);
			const row = idTag
				? `${padLeft}${leftPart}${" ".repeat(gap)}${paint(idTag, muted)}`
				: `${padLeft}${leftPart}`;
			out.push(truncateAnsi(row, safeWidth));
		}
	} else {
		const emptyLabel =
			recentSessions === undefined
				? "Session ledger · type a prompt below to start"
				: "Clean ledger · no prior sessions in this workspace";
		out.push(centerAnsi(truncateAnsi(paint(emptyLabel, muted), safeWidth), safeWidth));
	}

	out.push(hairline);
	out.push("");

	const hint = welcomeTip
		? `${welcomeTip} · /help · shift+tab mode`
		: "Type a message to start · /help · /model · /theme · shift+tab mode";
	out.push(centerAnsi(truncateAnsi(paint(hint, muted), safeWidth), safeWidth));
	return out;
}

/** 017 · Editorial Zen welcome surface: left-column typographic margin labels
 *  (`NAKATA`, `MODEL`, `SESSIONS`, `KEYS`) and zero background box noise. */
export function renderZenWelcome(
	recentSessions: WelcomeSessionCard[] | undefined,
	width: number,
	theme: Theme,
	modelName: string,
	cwd: string,
	welcomeTip?: string,
): string[] {
	const safeWidth = Math.max(1, width);
	const accent = theme.userRail ?? theme.header;
	const muted = theme.composerHint ?? theme.system;
	const ruleColor = theme.hairline ?? theme.markdown.border;
	const shortCwd = compactWelcomeCwd(cwd);

	if (safeWidth < 48) {
		return [
			truncateAnsi(`${paintBold("nakata", theme.header)} · ${paint("Editorial Zen", accent)}`, safeWidth),
			truncateAnsi(`${paint(modelName || "model", theme.assistant)} · ${paint(shortCwd, muted)}`, safeWidth),
		];
	}

	const inner = Math.max(12, safeWidth - 10);
	const rowWithMargin = (label: string, labelColor: string, body: string): string => {
		const prefix = label
			? `${" ".repeat(Math.max(0, 8 - label.length))}${paintBold(label, labelColor)}  `
			: "          ";
		return `${prefix}${truncateAnsi(body, inner)}`;
	};

	const out: string[] = [
		rowWithMargin(
			"NAKATA",
			accent,
			`${paintBold("Editorial Zen", theme.user)}  ${paint("— zero-noise typographic workspace", muted)}`,
		),
		rowWithMargin(
			"MODEL",
			theme.toolRunning,
			`${paint(modelName || "model", theme.assistant)}  ${paint("·", muted)}  ${paint(shortCwd, muted)}`,
		),
		rowWithMargin("", muted, paint("─".repeat(Math.min(56, inner)), ruleColor)),
	];

	const sessions = recentSessions?.slice(0, 3) ?? [];
	if (sessions.length > 0) {
		for (let i = 0; i < sessions.length; i++) {
			const s = sessions[i]!;
			const tag = `#${s.seq ?? i + 1}`;
			const title = s.title.replace(/\s+/g, " ").trim() || "(untitled)";
			const line = `${paintBold(tag, accent)}  ${paint(truncateAnsi(title, Math.max(8, inner - 10)), theme.assistant)}`;
			out.push(rowWithMargin(i === 0 ? "SESSIONS" : "", muted, line));
		}
	} else {
		out.push(
			rowWithMargin(
				"SESSIONS",
				muted,
				paint("Clean page — type a prompt below to begin.", muted),
			),
		);
	}

	out.push(rowWithMargin("", muted, paint("─".repeat(Math.min(56, inner)), ruleColor)));
	const hint = welcomeTip
		? `${welcomeTip} · /help · /theme`
		: "enter send · /theme · /model · /help · shift+tab mode";
	out.push(rowWithMargin("KEYS", muted, paint(hint, muted)));
	return out;
}

/** 016 · Framed Studio Cards welcome surface: floating rounded card
 *  (`╭─ ◆ NAKATA STUDIO ───╮`) with workspace telemetry and recent sessions. */
export function renderStudioWelcome(
	recentSessions: WelcomeSessionCard[] | undefined,
	width: number,
	theme: Theme,
	modelName: string,
	cwd: string,
	welcomeTip?: string,
): string[] {
	const safeWidth = Math.max(1, width);
	const accent = theme.userRail ?? theme.header;
	const muted = theme.composerHint ?? theme.system;
	const borderColor = theme.hairline ?? theme.markdown.border;
	const cardBg = theme.surfaceBg ?? theme.userBg;
	const cardBgAnsi = colorToAnsi(cardBg, true);
	const shortCwd = compactWelcomeCwd(cwd);

	if (safeWidth < 28) {
		return [
			truncateAnsi(`${paintBold("◆ NAKATA STUDIO", accent)}`, safeWidth),
			truncateAnsi(`${paint(modelName || "model", theme.assistant)} · ${paint(shortCwd, muted)}`, safeWidth),
		];
	}

	const inner = Math.max(8, safeWidth - 4);
	const titleLabel = "◆ NAKATA STUDIO";
	const topDashCount = Math.max(1, safeWidth - titleLabel.length - 5);
	const topRow = `${cardBgAnsi}${paint("╭─ ", borderColor)}${paintBold(titleLabel, accent)}${paint(` ${"─".repeat(topDashCount)}╮`, borderColor)}${RESET}`;
	const bottomRow = `${cardBgAnsi}${paint(`╰${"─".repeat(Math.max(0, safeWidth - 2))}╯`, borderColor)}${RESET}`;

	const frameBodyLine = (content: string): string => {
		const clipped = truncateAnsi(content, inner);
		const vis = ansiVisibleWidth(clipped);
		const pad = " ".repeat(Math.max(0, inner - vis));
		const keepBg = clipped.split(RESET).join(`${RESET}${cardBgAnsi}`).split("\x1b[49m").join(`\x1b[49m${cardBgAnsi}`);
		return `${cardBgAnsi}${paint("│", borderColor)} ${keepBg}${pad} ${paint("│", borderColor)}${RESET}`;
	};

	const out: string[] = [
		topRow,
		frameBodyLine(
			`${paintBold("Framed Studio Cards", theme.user)}  ${paint("·", muted)}  ${paint(modelName || "model", theme.toolRunning)}  ${paint("·", muted)}  ${paint(shortCwd, theme.toolTarget ?? muted)}`,
		),
		frameBodyLine(paint("─".repeat(inner), borderColor)),
	];

	const sessions = recentSessions?.slice(0, 3) ?? [];
	if (sessions.length > 0) {
		for (let i = 0; i < sessions.length; i++) {
			const s = sessions[i]!;
			const tag = `#${s.seq ?? i + 1}`;
			const title = s.title.replace(/\s+/g, " ").trim() || "(untitled)";
			out.push(
				frameBodyLine(
					`${paintBold(tag, accent)}  ${paint(truncateAnsi(title, Math.max(8, inner - 8)), theme.assistant)}`,
				),
			);
		}
	} else {
		out.push(
			frameBodyLine(paint("Studio ready · type a prompt below to open a card.", muted)),
		);
	}

	out.push(frameBodyLine(paint("─".repeat(inner), borderColor)));
	const hint = welcomeTip
		? `${welcomeTip} · /help · /theme`
		: "enter send · /theme · /model · /help · shift+tab mode";
	out.push(frameBodyLine(paint(hint, muted)));
	out.push(bottomRow);
	return out;
}
