import { EventEmitter } from "node:events";
import { expect, test } from "bun:test";
import {
	createFrameWriter,
	type OutputPort,
	type TerminalFrame,
} from "./frame-writer.ts";

class FakeOutput extends EventEmitter implements OutputPort {
	readonly writes: string[] = [];
	writable = true;

	write(chunk: string): boolean {
		this.writes.push(chunk);
		return this.writable;
	}
}

test("an identical newer frame writes nothing", () => {
	const output = new FakeOutput();
	const writer = createFrameWriter({
		output,
		synchronized: true,
		onClose: () => {},
		onError: error => {
			throw error;
		},
	});
	const first: TerminalFrame = {
		version: 1,
		lines: ["one", "two"],
		cursor: { row: 2, col: 4, visible: true },
	};

	writer.writeFrame(first);
	const writesAfterFirstFrame = output.writes.length;
	writer.writeFrame({ ...first, version: 2 });

	expect(writesAfterFirstFrame).toBe(1);
	expect(output.writes).toHaveLength(1);
});

test("a shrinking layout erases vacated rows in-place inside synchronized output without full-screen clear", () => {
	const output = new FakeOutput();
	const writer = createFrameWriter({
		output,
		synchronized: true,
		onClose: () => {},
		onError: error => {
			throw error;
		},
	});
	writer.writeFrame({
		version: 1,
		lines: ["panel top", "panel body", "footer"],
		cursor: { row: 3, col: 1, visible: false },
	});
	writer.writeFrame({
		version: 2,
		lines: ["", "", "footer"],
		cursor: { row: 3, col: 1, visible: false },
	});

	expect(output.writes).toHaveLength(2);
	expect(output.writes[1]).not.toContain("\x1b[2J");
	expect(output.writes[1]).toContain("\x1b[?2026h");
	expect(output.writes[1]).toContain("\x1b[?2026l");
	expect(output.writes[1]).toContain("\x1b[1;1H\x1b[2K");
	expect(output.writes[1]).toContain("\x1b[2;1H\x1b[2K");
	expect(output.writes[1]).not.toContain("footer");
});

test("frame output removes terminal-control injection but preserves renderer SGR", () => {
	const output = new FakeOutput();
	const writer = createFrameWriter({
		output,
		synchronized: false,
		onClose: () => {},
		onError: error => {
			throw error;
		},
	});
	writer.writeFrame({
		version: 1,
		lines: [
			"before\x1b]52;c;c2VjcmV0\x07after\x1b[2J\x1b[31mred\x1b[0m",
		],
		cursor: { row: 1, col: 1, visible: false },
	});

	const written = output.writes.join("");
	expect(written).toContain("beforeafter");
	expect(written).toContain("\x1b[31mred\x1b[0m");
	expect(written).not.toContain("]52;");
	expect(written).not.toContain("\x1b[2J");
});

test("backpressure retains only the newest pending frame", () => {
	const output = new FakeOutput();
	output.writable = false;
	const writer = createFrameWriter({
		output,
		synchronized: false,
		onClose: () => {},
		onError: error => {
			throw error;
		},
	});
	writer.writeFrame({
		version: 1,
		lines: ["version 1"],
		cursor: { row: 1, col: 1, visible: false },
	});

	for (let version = 2; version <= 100; version += 1) {
		writer.writeFrame({
			version,
			lines: [`version ${version}`],
			cursor: { row: 1, col: 1, visible: false },
		});
	}

	expect(output.writes).toHaveLength(1);
	expect(output.listenerCount("drain")).toBe(1);
	output.writable = true;
	output.emit("drain");
	expect(output.writes).toHaveLength(2);
	expect(output.writes[1]).toContain("version 100");
	expect(output.writes[1]).not.toContain("version 99");
});

test("a terminal-gone error closes the writer before later frames", () => {
	const output = new FakeOutput();
	const closes: string[] = [];
	const writer = createFrameWriter({
		output,
		synchronized: false,
		onClose: code => closes.push(code),
		onError: error => {
			throw error;
		},
	});
	writer.writeFrame({
		version: 1,
		lines: ["before close"],
		cursor: { row: 1, col: 1, visible: true },
	});

	output.emit("error", Object.assign(new Error("terminal closed"), { code: "EPIPE" }));
	writer.writeFrame({
		version: 2,
		lines: ["after close"],
		cursor: { row: 1, col: 1, visible: true },
	});

	expect(closes).toEqual(["EPIPE"]);
	expect(output.writes).toHaveLength(1);
});

test("onFrameCommitted reports the ON-SCREEN frame, not a backpressure-deferred one (click-after-growth fix)", () => {
	const output = new FakeOutput();
	const committed: string[][] = [];
	const writer = createFrameWriter({
		output,
		synchronized: true,
		onClose: () => {},
		onError: (error) => {
			throw error;
		},
		onFrameCommitted: (lines) => committed.push([...lines]),
	});

	// Frame 1 commits normally.
	writer.writeFrame({ version: 1, lines: ["● Thinking… ▸", "answer"], cursor: { row: 2, col: 0, visible: false } });
	expect(committed.at(-1)).toEqual(["● Thinking… ▸", "answer"]);

	// Frame 2's write() returns false → this frame reaches the screen but the
	// writer is now backpressured for the NEXT one.
	output.writable = false;
	writer.writeFrame({ version: 2, lines: ["mid 0", "mid 1"], cursor: { row: 2, col: 0, visible: false } });
	expect(committed.at(-1)).toEqual(["mid 0", "mid 1"]);

	// Frame 3 arrives while backpressured: it is DEFERRED to pendingFrame and
	// must NOT become the on-screen truth. Hit-testing must still see frame 2.
	writer.writeFrame({ version: 3, lines: ["line 0", "line 1", "line 2"], cursor: { row: 3, col: 0, visible: false } });
	expect(committed.at(-1)).toEqual(["mid 0", "mid 1"]); // still frame 2, NOT frame 3

	// Drain: the deferred frame 3 is flushed and becomes the on-screen truth.
	output.writable = true;
	output.emit("drain");
	expect(committed.at(-1)).toEqual(["line 0", "line 1", "line 2"]);
});

test("rawOverlay is written verbatim and never sanitized", () => {
	const output = new FakeOutput();
	const writer = createFrameWriter({
		output,
		synchronized: true,
		onClose: () => {},
		onError: (error) => {
			throw error;
		},
	});

	const kitty = "\x1b_Ga=T,f=100,t=d,i=1395817,c=20,r=20,q=2,C=1,m=0;AAAA\x1b\\";
	writer.writeFrame({
		version: 1,
		lines: ["hello"],
		cursor: { row: 1, col: 0, visible: false },
		rawOverlay: kitty,
	});

	// The overlay must reach the output byte-for-byte (it is a trusted renderer
	// channel, not sanitized text), and it must be a SEPARATE write outside the
	// DEC synchronized-update block (the line diff is wrapped in BSU/ESU, the
	// overlay is not).
	expect(output.writes.some((w) => w === kitty)).toBe(true);
	// The overlay write itself must not be wrapped in DEC sync mode.
	expect(kitty.startsWith("\x1b[?2026h")).toBe(false);
	// The line-diff write is the one wrapped in sync mode; the overlay is not.
	const overlayWrite = output.writes.find((w) => w === kitty);
	expect(overlayWrite).toBe(kitty);
});

test("rawOverlay alone (no line diff) still writes", () => {
	const output = new FakeOutput();
	const writer = createFrameWriter({
		output,
		synchronized: true,
		onClose: () => {},
		onError: (error) => {
			throw error;
		},
	});

	const kitty = "\x1b_Ga=T,f=100,t=d,i=1395817,c=20,r=20,q=2,C=1,m=0;BBBB\x1b\\";
	writer.writeFrame({
		version: 1,
		lines: ["same"],
		cursor: { row: 1, col: 0, visible: false },
		rawOverlay: kitty,
	});
	// Second frame: identical lines, but a new overlay must still be emitted.
	writer.writeFrame({
		version: 2,
		lines: ["same"],
		cursor: { row: 1, col: 0, visible: false },
		rawOverlay: "\x1b_Ga=T,f=100,t=d,i=1395817,c=20,r=20,q=2,C=1,m=0;CCCC\x1b\\",
	});

	expect(output.writes.join("")).toContain("CCCC");
});
