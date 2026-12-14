export const MAX_FRAME_BYTES = 2 * 1024 * 1024;
export const forbiddenKey = (key: string): boolean => ["__proto__", "constructor", "prototype"].includes(key);
export function safeText(value: string, multiline = false): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if ((code < 32 && !(multiline && [9, 10, 13].includes(code))) || (code >= 127 && code <= 159)) return false;
	}
	return true;
}
export function safeId(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) && !forbiddenKey(value);
}
export function safePath(value: string): boolean {
	return value.length > 0 && value.length <= 4096 && safeText(value) && !value.split(/[\\/]/).includes("..");
}
export function objectValue(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value) &&
		(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
export function validPayload(value: unknown): boolean {
	let nodes = 0;
	let bytes = 0;
	function visit(item: unknown, depth: number): boolean {
		if (++nodes > 20000 || depth > 32) return false;
		if (typeof item === "string") {
			bytes += Buffer.byteLength(item);
			return bytes <= MAX_FRAME_BYTES && safeText(item, true);
		}
		if (typeof item === "number") return Number.isFinite(item);
		if (item === null || typeof item === "boolean") return true;
		if (Array.isArray(item)) return item.every((child) => visit(child, depth + 1));
		if (!objectValue(item)) return false;
		return Object.entries(item).every(([key, child]) => !forbiddenKey(key) && safeText(key) && visit(key, depth + 1) && visit(child, depth + 1));
	}
	return visit(value, 0);
}
export function validRequest(value: unknown): boolean {
	if (!objectValue(value) || !validPayload(value)) return false;
	const { id, method, params, jsonrpc } = value;
	return (jsonrpc === undefined || jsonrpc === "2.0") &&
		(typeof method === "string" && method.length > 0 && method.length <= 256 && safeText(method)) &&
		(id === undefined || id === null || (typeof id === "number" && Number.isSafeInteger(id)) || (typeof id === "string" && id.length <= 256 && safeText(id))) &&
		(params === undefined || (objectValue(params) && (params.arguments === undefined || objectValue(params.arguments))));
}
/** Byte-bounded line decoder; discard the entire oversized frame, including its suffix. */
export function frameReader(line: (text: string) => void, oversized: () => void, maxBytes = MAX_FRAME_BYTES): (chunk: Buffer | string) => void {
	const buffer = Buffer.alloc(maxBytes);
	let size = 0;
	let dropping = false;
	return (chunk) => {
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		let start = 0;
		while (start < bytes.length) {
			const newline = bytes.indexOf(10, start);
			const end = newline < 0 ? bytes.length : newline;
			const part = bytes.subarray(start, end);
			if (!dropping && size + part.length > maxBytes) {
				dropping = true;
				size = 0;
				oversized();
			}
			if (!dropping && part.length) {
				part.copy(buffer, size);
				size += part.length;
			}
			if (newline < 0) break;
			if (!dropping) {
				const text = buffer.subarray(0, size).toString("utf8").trim();
				if (text) line(text);
			}
			size = 0;
			dropping = false;
			start = end + 1;
		}
	};
}
