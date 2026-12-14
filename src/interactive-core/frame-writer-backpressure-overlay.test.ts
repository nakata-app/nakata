import { EventEmitter } from "node:events";
import { expect, test } from "bun:test";
import { createFrameWriter, type OutputPort } from "./frame-writer.ts";

class BackpressuredOutput extends EventEmitter implements OutputPort {
	readonly writes: string[] = [];
	writable = false;

	write(chunk: string): boolean {
		this.writes.push(chunk);
		return this.writable;
	}
}

test("raw overlay skipped by a backpressured line write is flushed on drain", () => {
	const output = new BackpressuredOutput();
	const writer = createFrameWriter({
		output,
		synchronized: true,
		onClose: () => {},
		onError: error => { throw error; },
	});
	const overlay = "\x1b_Ga=T,f=100,t=d,i=42,c=4,r=2,q=2,C=1,m=0;AAAA\x1b\\";

	writer.writeFrame({
		version: 1,
		lines: ["welcome"],
		cursor: { row: 1, col: 1, visible: false },
		rawOverlay: overlay,
	});

	// The line diff was accepted but applied backpressure; the overlay has not
	// been written yet and must remain queued rather than disappearing.
	expect(output.writes).toHaveLength(1);
	expect(output.writes[0]).not.toContain(overlay);

	output.writable = true;
	output.emit("drain");

	expect(output.writes).toHaveLength(2);
	expect(output.writes[1]).toBe(overlay);
	writer.dispose();
});
