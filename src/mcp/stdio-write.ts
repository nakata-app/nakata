/** Transient kernel back-pressure codes a pipe/socket write can throw. */
const TRANSIENT_WRITE_CODES = new Set(["ENOBUFS", "EAGAIN"]);
const WRITE_RETRY_DELAY_MS = 20;
const WRITE_RETRY_LIMIT = 250; // ~5s of sustained pressure before giving up

const writeQueues = new WeakMap<NodeJS.WritableStream, { lines: string[]; draining: boolean }>();

/**
 * Write one JSON-RPC line to a stdio transport, preserving order across calls.
 *
 * A synchronous ENOBUFS/EAGAIN from the stdout pipe (seen on macOS when many
 * processes spawn at once) used to escape from a response `.then` in both
 * MCP servers and kill the process with exit 1, which the client surfaced
 * as "MCP server exited (code 1)". Now it backs off briefly and retries in
 * place. Only sustained pressure past WRITE_RETRY_LIMIT, or any other error,
 * is still fatal.
 */
export function enqueueLine(output: NodeJS.WritableStream, line: string): void {
	let queue = writeQueues.get(output);
	if (!queue) {
		queue = { lines: [], draining: false };
		writeQueues.set(output, queue);
	}
	queue.lines.push(line);
	if (queue.draining) return;
	queue.draining = true;
	let retries = 0;
	const step = (): void => {
		while (queue.lines.length > 0) {
			try {
				output.write(queue.lines[0]!);
				queue.lines.shift();
				retries = 0;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException | undefined)?.code;
				if (code && TRANSIENT_WRITE_CODES.has(code) && retries < WRITE_RETRY_LIMIT) {
					retries += 1;
					setTimeout(step, WRITE_RETRY_DELAY_MS);
					return;
				}
				queue.draining = false;
				throw error;
			}
		}
		queue.draining = false;
	};
	step();
}
