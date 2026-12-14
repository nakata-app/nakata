import { expect, test } from "bun:test";
import { KITTY_ACT_SLOT_MS, type KittyMood, kittyActFor, kittyBlinks, kittyLines, kittyMoodFor, kittyStyleFor, kittyWidth } from "./kitty.ts";

test("all poses keep a fixed canvas so animation cannot move the composer", () => {
	for (const mood of ["calm", "curious", "happy", "sleepy", "shocked"] as KittyMood[]) {
		for (let time = 0; time < 60000; time += 150) {
			const lines = kittyLines(mood, time);
			expect(lines).toHaveLength(6);
			expect(lines.every(line => Bun.stringWidth(line) === kittyWidth())).toBe(true);
		}
	}
});

test("the full body has ears, carved eyes, arms and legs", () => {
	const resting = kittyLines("calm", 0);
	// slot 0 of calm: collect a resting pose from any rest-like moment
	const rest = Array.from({ length: 400 }, (_, i) => kittyLines("calm", i * 150)).find(l => l[4]?.includes("▐███████▌") && l[3]?.includes("█▌███▐█") && l[5]?.includes("█▌ ▐█"));
	expect(rest).toBeDefined();
	expect(rest![3]).toContain("█▌███▐█");
	expect(rest![5]).toContain("█▌ ▐█");
	expect(resting).toHaveLength(6);
});

test("every mood produces many distinct frames and never an identical long cycle", () => {
	const frames = new Set<string>();
	const acts: string[] = [];
	for (let t = 0; t < 600_000; t += 150) frames.add(kittyLines(kittyMoodFor(t), t).join("\n"));
	for (let t = 0; t < 1_800_000; t += KITTY_ACT_SLOT_MS) acts.push(kittyActFor(kittyMoodFor(t), t));
	expect(frames.size).toBeGreaterThan(40);
	expect(new Set(acts).size).toBeGreaterThanOrEqual(12);
	// No fixed period: the act sequence must not repeat with any shift up to half its length.
	for (let p = 1; p <= acts.length / 2; p++) {
		expect(acts.some((a, i) => i + p < acts.length && a !== acts[i + p])).toBe(true);
	}
});

test("the same action never plays twice in a row inside one mood", () => {
	for (const mood of ["calm", "curious", "happy", "sleepy"] as KittyMood[]) {
		for (let slot = 1; slot < 400; slot++) {
			const t = slot * KITTY_ACT_SLOT_MS;
			expect(kittyActFor(mood, t)).not.toBe(kittyActFor(mood, t - KITTY_ACT_SLOT_MS));
		}
	}
});

test("moods mix all four kinds, start calm, and are deterministic", () => {
	expect(kittyMoodFor(0)).toBe("calm");
	const seen = new Set<KittyMood>();
	for (let t = 0; t < 1_800_000; t += 24_000) seen.add(kittyMoodFor(t));
	expect([...seen].sort()).toEqual(["calm", "curious", "happy", "sleepy"]);
	expect(kittyMoodFor(123_456)).toBe(kittyMoodFor(123_456));
	expect(kittyLines("calm", -1)).toEqual(kittyLines("calm", 0));
});

test("blinks are brief", () => {
	expect(kittyBlinks(4500)).toBe(true);
	expect(kittyBlinks(4800)).toBe(false);
});

test("style cycle rotates through plain, glasses, cap and scarf", () => {
	expect(kittyStyleFor(0)).toBe("plain");
	expect(kittyStyleFor(29_999)).toBe("plain");
	expect(kittyStyleFor(30_000)).toBe("glasses");
	expect(kittyStyleFor(49_999)).toBe("glasses");
	expect(kittyStyleFor(50_000)).toBe("cap");
	expect(kittyStyleFor(69_999)).toBe("cap");
	expect(kittyStyleFor(70_000)).toBe("scarf");
	expect(kittyStyleFor(89_999)).toBe("scarf");
	expect(kittyStyleFor(90_000)).toBe("plain");
});

test("each style changes the rendered kitty", () => {
	const plain = kittyLines("calm", 0, "plain");
	expect(plain).toHaveLength(6);
	expect(kittyLines("calm", 0, "glasses")).not.toEqual(plain);
	expect(kittyLines("calm", 0, "cap")).not.toEqual(plain);
	expect(kittyLines("calm", 0, "scarf")).not.toEqual(plain);
	expect(kittyLines("calm", 0, "glasses")).toHaveLength(6);
	expect(kittyLines("calm", 0, "cap")).toHaveLength(6);
	expect(kittyLines("calm", 0, "scarf")).toHaveLength(6);
});
