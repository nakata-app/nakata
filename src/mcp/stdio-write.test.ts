import { describe, expect, test } from "bun:test";
import { enqueueLine } from "./stdio-write.ts";

/** A writable whose first `failures` writes throw a transient errno. */
function flakyStream(failures: number, code = "ENOBUFS") {
	const written: string[] = [];
	let remaining = failures;
	let attempts = 0;
	const stream = {
		write(chunk: string): boolean {
			attempts += 1;
			if (remaining > 0) {
				remaining -= 1;
				const error = new Error(`${code}: no buffer space available, write`) as NodeJS.ErrnoException;
				error.code = code;
				throw error;
			}
			written.push(chunk);
			return true;
		},
	} as unknown as NodeJS.WritableStream;
	return { stream, written, attempts: () => attempts };
}

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("agent-mcp stdio write", () => {
	test("retries a transient ENOBUFS instead of throwing, keeping line order", async () => {
		const { stream, written, attempts } = flakyStream(2);
		expect(() => {
			enqueueLine(stream, "a\n");
			enqueueLine(stream, "b\n");
			enqueueLine(stream, "c\n");
		}).not.toThrow();
		await settle(120);
		expect(written).toEqual(["a\n", "b\n", "c\n"]);
		expect(attempts()).toBe(5); // 2 failed + 3 delivered
	});

	test("a non-transient error still surfaces", () => {
		const { stream } = flakyStream(1, "EPIPE");
		expect(() => enqueueLine(stream, "x\n")).toThrow(/EPIPE/);
	});

	test("drains thousands of queued lines under ENOBUFS backpressure in FIFO order", async () => {
		const { stream, written } = flakyStream(1);
		const total = 5000;
		for (let i = 0; i < total; i++) {
			enqueueLine(stream, `${i}\n`);
		}
		await settle(100);
		expect(written).toHaveLength(total);
		expect(written[0]).toBe("0\n");
		expect(written[total - 1]).toBe(`${total - 1}\n`);
	});
});
