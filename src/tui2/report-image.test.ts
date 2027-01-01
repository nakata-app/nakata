import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { createFrameWriter } from "../interactive-core/frame-writer.ts";
import { createImagePlacement } from "./report-image.ts";

const image = { png: "aGVsbG8=", width: 720, height: 960, cellAspect: 0.5 };

test("panel fits portrait and landscape, avoids idle uploads and clears only its ID", () => {
	const panel = createImagePlacement();
	const placement = panel.place(image, 50, 60, 20);
	expect(placement).toContain("\x1b[3;68H");
	expect(placement).toContain("c=30,r=20,");
	expect(panel.place(image, 50, 60, 20)).toBe("");
	expect(panel.place(image, 0, 60, 20)).toContain("a=d,d=I");
	expect(panel.place({ ...image, width: 1920 }, 0, 60, 20)).toContain("c=60,r=15,");
	expect(panel.clear()).toContain("a=d,d=I");
	expect(panel.clear()).toBe("");
});

test("a coalesced frame cannot steal the only image upload or resurrect a suspended panel", () => {
	const panel = createImagePlacement();
	const writes: string[] = [];
	let blocked = true;
	const output = Object.assign(new EventEmitter(), {
		write(value: string) { writes.push(value); return !blocked; },
	});
	const writer = createFrameWriter({ output, synchronized: false, onClose() {}, onError(e) { throw e; } });
	const frame = (version: number) => writer.writeFrame({
		version, cursor: { col: 1, row: 1, visible: false }, lines: [String(version)],
		rawOverlay: () => panel.place(image, version, 60, 20),
	});
	frame(1);
	frame(2);
	writer.cancelPendingOverlay();
	panel.clear();
	blocked = false;
	output.emit("drain");
	expect(writes.join("")).not.toContain("a=T");
	frame(3);
	expect(writes.join("")).toContain("a=T");
	writer.dispose();
});
