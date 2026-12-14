/** A full-body pixel companion. Every pose occupies the same six-row canvas. */
import { animationFrame } from "./animation-clock.ts";

export type KittyMood = "calm" | "curious" | "happy" | "sleepy" | "shocked";
export type KittyStyle = "plain" | "glasses" | "cap" | "scarf";
export const KITTY_STYLE_PERIOD_MS = 90_000;
export const MASCOT_COLOR = "rgb(218,151,112)";

/** Stil dongusu: once sade haliyle taninir, sonra aksesuarlar degisir. */
export function kittyStyleFor(timeMs: number): KittyStyle {
	const t = Math.max(0, timeMs) % KITTY_STYLE_PERIOD_MS;
	if (t < 30_000) return "plain";
	if (t < 50_000) return "glasses";
	if (t < 70_000) return "cap";
	return "scarf";
}

/** Deterministik karistirici: zaman dilimlerinden tekrarsiz gorunen secimler uretir. */
function hash(n: number): number {
	let h = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b);
	h ^= h >>> 13;
	h = Math.imul(h, 0xc2b2ae35);
	h ^= h >>> 16;
	return h >>> 0;
}

const MOOD_POOL: KittyMood[] = ["calm", "calm", "curious", "happy", "happy", "sleepy"];
export const KITTY_MOOD_BLOCK_MS = 24_000;

/**
 * Ruh hali 24 sn'lik bloklarla degisir. Her 6 blokluk tur havuzun tohumlu bir
 * karisimidir: oranlar dengeli kalir, sira ise bir dongu olarak tekrar etmez.
 */
export function kittyMoodFor(timeMs: number): KittyMood {
	const block = Math.floor(Math.max(0, timeMs) / KITTY_MOOD_BLOCK_MS);
	if (block === 0) return "calm";
	const round = Math.floor(block / MOOD_POOL.length);
	const order = [...MOOD_POOL];
	for (let i = order.length - 1; i > 0; i--) {
		const j = hash(round * 101 + i) % (i + 1);
		[order[i], order[j]] = [order[j]!, order[i]!];
	}
	return order[block % MOOD_POOL.length]!;
}

export function kittyBlinks(timeMs: number): boolean {
	return Math.max(0, timeMs) % 4800 >= 4500;
}

export function kittyWidth(): number { return 14; }

// Kedi 18x10 piksellik bir harita olarak cizilir ve her 2x2 piksel tek bir
// ceyrek-blok karaktere (▘▝▖▗▌▐▛▜▙▟ ...) cevrilir. Elle karakter dizmek
// yerine piksel cizmek her pozu simetrik ve ayni oranda tutar.
const QUADRANTS = " ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█";
const PX_W = 18;

function toBlocks(px: string[]): string[] {
	const on = (x: number, y: number) => (px[y]?.[x] === "#" ? 1 : 0);
	const out: string[] = [];
	for (let y = 0; y < px.length; y += 2) {
		let row = "";
		for (let x = 0; x < PX_W; x += 2) {
			row += QUADRANTS[on(x, y) | (on(x + 1, y) << 1) | (on(x, y + 1) << 2) | (on(x + 1, y + 1) << 3)];
		}
		out.push(row);
	}
	return out;
}

function setPx(px: string[], x: number, y: number, value: "#" | "."): void {
	const row = px[y]!;
	px[y] = row.slice(0, x) + value + row.slice(x + 1);
}

type Eyes = "open" | "closed" | "happy" | "wide";
type Arms = "rest" | "waveUp" | "waveSide" | "danceLeft" | "danceRight" | "stretch";
type Legs = "rest" | "stepLeft" | "stepRight" | "liftLeft" | "liftRight";

// Kollar govdeye eklenen piksellerdir: [x, y] listesi. Kalkan kol dirsekten
// (govde yaninda) baslayip yukari uzanir.
const ARM_PX: Record<Arms, [number, number][]> = {
	rest: [[1, 6], [1, 7], [16, 6], [16, 7]],
	waveUp: [[1, 6], [1, 7], [16, 6], [16, 7], [16, 5], [17, 4], [17, 3], [17, 2], [17, 1], [17, 0]],
	waveSide: [[1, 6], [1, 7], [16, 6], [16, 7], [16, 4], [17, 3], [17, 2]],
	danceLeft: [[1, 5], [0, 4], [0, 3], [0, 2], [0, 1], [0, 0], [16, 5], [16, 6]],
	danceRight: [[16, 5], [17, 4], [17, 3], [17, 2], [17, 1], [17, 0], [1, 5], [1, 6]],
	stretch: [[1, 4], [0, 3], [0, 2], [0, 1], [0, 0], [16, 4], [17, 3], [17, 2], [17, 1], [17, 0]],
};

const LEG_PX: Record<Legs, [string, string]> = {
	rest: ["....###....###....", "....###....###...."],
	stepLeft: ["....###....###....", "...###......##...."],
	stepRight: ["....###....###....", "....##......###..."],
	liftLeft: ["....###....###....", "...........###...."],
	liftRight: ["....###....###....", "....###..........."],
};

function drawKitty(eyes: Eyes, look: number, arms: Arms, legs: Legs, style: KittyStyle): string[] {
	const px = [
		"...#..........#...",
		"...##........##...",
		"...############...",
		"..##############..",
		"..##############..",
		"..##############..",
		"..##############..",
		"..##############..",
		...LEG_PX[legs],
	];
	// Gozler: govdeden oyulan bosluklar. look=-1/+1 bakisi yana kaydirir.
	for (const x of [5 + look, 12 + look]) {
		const outer = x < 9 ? x - 1 : x + 1;
		if (eyes === "open" || eyes === "wide") { setPx(px, x, 4, "."); setPx(px, x, 5, "."); }
		if (eyes === "wide") { setPx(px, outer, 4, "."); setPx(px, outer, 5, "."); }
		if (eyes === "closed") setPx(px, x, 5, ".");
		if (eyes === "happy") setPx(px, x, 4, ".");
	}
	if (style === "glasses") {
		// Iki yuvarlak cam ve aradaki kopru; gozbebekleri camin icinde kalir.
		px[4] = "..##...####...##..";
		px[5] = "..##.#.####.#.##..";
	}
	if (style === "cap") {
		// Kulaklar sapkanin altinda kalir; siperlik saga uzanir.
		px[0] = "....##########....";
		px[1] = "...#############..";
		px[2] = "..................";
	}
	if (style === "scarf") {
		// Boyunda bir bosluk cizgisi ve sola sarkan atki ucu.
		px[6] = "..................";
		setPx(px, 2, 8, "#");
		setPx(px, 2, 9, "#");
	}
	for (const [x, y] of ARM_PX[arms]) setPx(px, x, y, "#");
	return toBlocks(px);
}

export type KittyAct =
	| "rest" | "walk" | "look" | "sway" | "hop" | "wave" | "peek"
	| "dance" | "shuffle" | "jump" | "stretch" | "sleep" | "nod" | "startle";

const ACTS: Record<KittyMood, KittyAct[]> = {
	calm: ["rest", "walk", "look", "sway", "hop", "startle"],
	curious: ["wave", "look", "peek", "walk", "sway"],
	happy: ["dance", "shuffle", "jump", "sway", "hop", "wave"],
	sleepy: ["stretch", "sleep", "nod", "rest"],
	shocked: ["startle"],
};
export const KITTY_ACT_SLOT_MS = 4000;

/**
 * Eylemler tur tur oynar: her tur, ruh halinin eylemlerinin tohumlu bir
 * karisimidir. Her eylem turda bir kez gelir, tur sinirinda da ayni eylem art
 * arda gelmez (tablo tekrarsiz, n >= 3 iken ilk-son cakismasi takasla cozulur).
 */
export function kittyActFor(mood: KittyMood, timeMs: number): KittyAct {
	const table = ACTS[mood];
	const n = table.length;
	if (n === 1) return table[0]!;
	const slot = Math.floor(Math.max(0, timeMs) / KITTY_ACT_SLOT_MS);
	const seed = MOOD_POOL.indexOf(mood) + 11;
	const shuffled = (round: number) => {
		const order = table.map((_, i) => i);
		for (let i = n - 1; i > 0; i--) {
			const j = hash(round * 131 + i * 7 + seed) % (i + 1);
			[order[i], order[j]] = [order[j]!, order[i]!];
		}
		return order;
	};
	const round = Math.floor(slot / n);
	const order = shuffled(round);
	if (round > 0 && order[0] === shuffled(round - 1)[n - 1]) [order[0], order[1]] = [order[1]!, order[0]!];
	return table[order[slot % n]!]!;
}

interface Pose { x: number; eyes: Eyes; look: number; arms: Arms; legs: Legs; hop: boolean; fx?: "z" | "spark" }

function poseFor(act: KittyAct, mood: KittyMood, t: number): Pose {
	const lt = t % KITTY_ACT_SLOT_MS;
	const slot = Math.floor(t / KITTY_ACT_SLOT_MS);
	const dir = hash(slot * 17 + 3) % 2 ? 1 : -1;
	const beat = animationFrame(lt, 300, 2);
	const idle: Eyes = mood === "happy" ? "happy" : mood === "shocked" ? "wide" : "open";
	const base: Pose = { x: 2, eyes: kittyBlinks(t) ? "closed" : idle, look: 0, arms: "rest", legs: "rest", hop: false };
	switch (act) {
		case "rest": return base;
		case "walk": {
			const step = Math.floor(lt / 300);
			const path = [1, 2, 2, 1, 0, -1, -2, -2, -1];
			if (step >= path.length) return base;
			return { ...base, x: 2 + dir * path[step]!, legs: step % 2 ? (step % 4 === 1 ? "stepLeft" : "stepRight") : "rest" };
		}
		case "look": {
			const looks = [0, -1, -1, 0, 1, 1, 0, -1, 0];
			return { ...base, look: looks[Math.floor(lt / 450) % looks.length]! };
		}
		case "sway": {
			const k = Math.floor(lt / 500) % 4;
			return { ...base, x: 2 + [0, 1, 0, -1][k]!, legs: k % 2 ? "stepLeft" : "rest" };
		}
		case "hop": return { ...base, eyes: base.eyes === "closed" ? "closed" : "happy", hop: lt < 2400 && Math.floor(lt / 600) % 2 === 1 };
		case "wave": return lt < 2800 ? { ...base, arms: beat ? "waveUp" : "waveSide" } : base;
		case "peek": return { ...base, eyes: lt < 1800 ? "wide" : base.eyes, look: lt < 900 ? -1 : lt < 1800 ? 1 : 0 };
		case "dance":
			return lt < 3600
				? { ...base, eyes: "happy", arms: beat ? "danceLeft" : "danceRight", legs: beat ? "liftLeft" : "liftRight", hop: Math.floor(lt / 600) % 2 === 1, fx: "spark" }
				: base;
		case "shuffle": {
			if (lt >= 3600) return base;
			const k = Math.floor(lt / 450);
			return { ...base, eyes: "happy", x: 2 + [0, 1, 2, 1, 0, -1, -2, -1][k % 8]!, arms: k % 2 ? "danceLeft" : "danceRight", legs: k % 2 ? "stepLeft" : "stepRight", fx: "spark" };
		}
		case "jump": return lt < 3000 ? { ...base, eyes: "happy", arms: "stretch", hop: Math.floor(lt / 500) % 2 === 1, fx: "spark" } : base;
		case "stretch": return lt < 1800 ? { ...base, eyes: "closed", arms: "stretch" } : base;
		case "sleep": return { ...base, eyes: "closed", fx: "z" };
		case "nod": return { ...base, eyes: Math.floor(lt / 700) % 3 === 2 ? "open" : "closed" };
		case "startle":
			return {
				...base,
				eyes: mood === "shocked" || lt < 2000 ? "wide" : base.eyes,
				arms: lt < 900 ? "stretch" : "rest",
				hop: lt < 900 && Math.floor(lt / 300) % 2 === 1,
			};
	}
}

function overlay(rows: string[], r: number, c: number, ch: string): void {
	const row = rows[r];
	if (row && row[c] === " ") rows[r] = row.slice(0, c) + ch + row.slice(c + 1);
}

export function kittyLines(mood: KittyMood, timeMs: number, style: KittyStyle = "plain"): string[] {
	const t = Math.max(0, timeMs);
	const pose = poseFor(kittyActFor(mood, t), mood, t);
	// Same fixed canvas for every pose: padding keeps centering from cancelling
	// the movement or shifting neighboring transcript/composer rows.
	const body = drawKitty(pose.eyes, pose.look, pose.arms, pose.legs, style);
	const rows = (pose.hop ? [...body, ""] : ["", ...body])
		.map(line => `${" ".repeat(pose.x)}${line}`.padEnd(kittyWidth()));
	if (pose.fx === "z") {
		const f = animationFrame(t, 900, 3);
		overlay(rows, 1, 11, "z");
		if (f >= 1) overlay(rows, 0, 12, f === 2 ? "Z" : "z");
	} else if (pose.fx === "spark") {
		const f = animationFrame(t, 300, 2);
		overlay(rows, f ? 1 : 2, 12, "*");
		overlay(rows, f ? 3 : 2, 0, "*");
	}
	return rows;
}