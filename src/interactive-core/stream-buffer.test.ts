import { expect, test } from "bun:test";
import {
	BoundedStreamBuffer,
	StreamBufferLimitError,
} from "./stream-buffer.ts";

test("UTF-8 byte overflow is rejected without mutating buffered content", () => {
	const buffer = new BoundedStreamBuffer({ maxBytes: 4, maxFragments: 8 });
	buffer.append("éé");

	expect(() => buffer.append("x")).toThrow(StreamBufferLimitError);
	expect(buffer.byteLength).toBe(4);
	expect(buffer.fragmentCount).toBe(1);
	expect(buffer.finish()).toBe("éé");
});

test("fragment overflow is rejected before the fragment array can grow", () => {
	const buffer = new BoundedStreamBuffer({ maxBytes: 100, maxFragments: 2 });
	buffer.append("a");
	buffer.append("b");

	expect(() => buffer.append("c")).toThrow(StreamBufferLimitError);
	expect(buffer.fragmentCount).toBe(2);
	expect(buffer.finish()).toBe("ab");
});

test("value snapshots are cached until another fragment arrives", () => {
	const buffer = new BoundedStreamBuffer({ maxBytes: 100, maxFragments: 10 });
	buffer.append("a");
	expect(buffer.value()).toBe("a");
	expect(buffer.value()).toBe("a");
	buffer.append("b");
	expect(buffer.value()).toBe("ab");
	expect(buffer.finish()).toBe("ab");
	expect(buffer.byteLength).toBe(0);
	expect(buffer.fragmentCount).toBe(0);
});
