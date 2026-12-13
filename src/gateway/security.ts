import { createHash, timingSafeEqual } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { resolveNakataStateDir } from "../utils/nakata-state-dir.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { assertNoSymlinkAncestors } from "../utils/private-path.ts";

export const MAX_BODY_BYTES = 1_000_000;
export const MAX_COMMAND_BYTES = 100_000;
export const MAX_STATE_BYTES = 16_000_000;
export const MAX_CONFIG_BYTES = 1_000_000;

export function hasControl(value: string, multiline = false): boolean {
	for (const char of value) {
		const code = char.charCodeAt(0);
		if (multiline && (code === 9 || code === 10 || code === 13)) continue;
		if (code < 32 || (code >= 127 && code <= 159)) return true;
	}
	return false;
}

export function validToken(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		Buffer.byteLength(value) <= 4096 &&
		!hasControl(value) &&
		!/\s/u.test(value)
	);
}

export function sameSecret(a: string, b: string): boolean {
	if (!validToken(a) || !validToken(b)) return false;
	const digest = (v: string) => createHash("sha256").update(v).digest();
	return timingSafeEqual(digest(a), digest(b));
}

export function strongSecret(value: unknown): boolean {
	return (
		validToken(value) &&
		Buffer.byteLength(value) >= 32 &&
		new Set(value).size >= 12
	);
}

export function safeJson(raw: string, legacyArchiveKeys = false): unknown {
	return JSON.parse(raw, (key: string, value: unknown) => {
		if (
			key === "__proto__" ||
			key === "constructor" ||
			key === "prototype" ||
			(hasControl(key) &&
				!(
					legacyArchiveKeys &&
					key.split("\n").length === 2 &&
					exactChatJid(key.split("\n")[0]) &&
					validToken(key.split("\n")[1])
				))
		)
			throw new Error("unsafe JSON key");
		if (typeof value === "number" && !Number.isFinite(value))
			throw new Error("unsafe JSON number");
		if (typeof value === "string" && hasControl(value, true))
			throw new Error("unsafe JSON value");
		return value;
	}) as unknown;
}

export function numericId(value: unknown): string {
	const id =
		typeof value === "number" && Number.isSafeInteger(value)
			? String(value)
			: value;
	return typeof id === "string" &&
		!hasControl(id) &&
		/^-?[1-9][0-9]{0,19}$/.test(id)
		? id
		: "";
}

export function validJid(value: unknown): value is string {
	return (
		typeof value === "string" &&
		!hasControl(value) &&
		/^(?:[1-9][0-9]{0,19}@s\.whatsapp\.net|[1-9][0-9]{0,24}(?:-[0-9]{1,24})?@g\.us)$/.test(
			value,
		)
	);
}

export function personalJid(value: unknown): string | null {
	if (typeof value !== "string" || hasControl(value)) return null;
	const match =
		/^([1-9][0-9]{0,24})(?::[0-9]{1,5})?@(s\.whatsapp\.net|lid)$/.exec(value);
	return match ? `${match[1]}@${match[2]}` : null;
}

export function gatewayPath(path: string): string {
	if (!path || hasControl(path)) throw new Error("invalid gateway path");
	const chain: string[] = [];
	let root = resolve(path);
	while (dirname(root) !== root) {
		chain.unshift(basename(root));
		root = dirname(root);
	}
	let current = root;
	for (let i = 0; i < chain.length; i++) {
		let next = join(current, chain[i]);
		if (chain[i] === ".svelka" && i < chain.length - 1) {
			const alias = resolveNakataStateDir(current);
			if (alias !== next) {
				const target = lstatSync(alias);
				const link = lstatSync(next);
				if (
					!target.isDirectory() ||
					(typeof process.getuid === "function" &&
						(target.uid !== process.getuid() || link.uid !== process.getuid()))
				)
					throw new Error("unsafe gateway state alias");
				next = alias;
			}
		}
		assertNoSymlinkAncestors(next, "gateway");
		current = next;
	}
	return current;
}

export function readGatewayBytes(
	path: string,
	maxBytes: number,
): { bytes: Buffer; mode: number } {
	if (!nonNegativeInteger(maxBytes) || maxBytes > MAX_STATE_BYTES)
		throw new Error("invalid gateway file limit");
	const target = gatewayPath(path);
	const fd = openSync(
		target,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const stat = fstatSync(fd);
		if (
			!stat.isFile() ||
			stat.nlink !== 1 ||
			stat.size > maxBytes ||
			(typeof process.getuid === "function" && stat.uid !== process.getuid())
		)
			throw new Error("unsafe or oversized gateway file");
		const chunks: Buffer[] = [];
		let total = 0;
		const chunk = Buffer.alloc(65536);
		for (;;) {
			const n = readSync(
				fd,
				chunk,
				0,
				Math.min(chunk.length, maxBytes + 1 - total),
				null,
			);
			if (!n) break;
			total += n;
			if (total > maxBytes) throw new Error("oversized gateway file");
			chunks.push(Buffer.from(chunk.subarray(0, n)));
		}
		return { bytes: Buffer.concat(chunks), mode: stat.mode };
	} finally {
		closeSync(fd);
	}
}

export function readGatewayFile(
	path: string,
	maxBytes: number,
): { text: string; mode: number } {
	const { bytes, mode } = readGatewayBytes(path, maxBytes);
	return {
		text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
		mode,
	};
}

export function nonNegativeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function boundedText(
	value: unknown,
	maxBytes = MAX_COMMAND_BYTES,
): value is string {
	return (
		typeof value === "string" &&
		Buffer.byteLength(value) <= maxBytes &&
		!hasControl(value, true)
	);
}

// Exact address, never strip a remote device suffix or cross a JID domain.
// The production config independently requires numeric WhatsApp JIDs; the
// symbolic local part supports explicitly configured injected sockets.
export function exactChatJid(value: unknown): value is string {
	return (
		typeof value === "string" &&
		!hasControl(value) &&
		/^(?:[A-Za-z0-9]{1,25}@s\.whatsapp\.net|[1-9][0-9]{0,24}@lid|[1-9][0-9]{0,24}(?:-[0-9]{1,24})?@g\.us)$/.test(
			value,
		)
	);
}

export function exactHandle(value: unknown): string | null {
	if (typeof value !== "string" || hasControl(value) || value.length > 254)
		return null;
	if (/^\+[1-9][0-9]{1,14}$/.test(value)) return value;
	if (
		/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(
			value,
		)
	)
		return value.toLowerCase();
	return null;
}

export function missingGatewayFile(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		error.code === "ENOENT"
	);
}

export function writeGatewayFile(
	path: string,
	text: string,
	maxBytes: number,
): void {
	if (
		!nonNegativeInteger(maxBytes) ||
		maxBytes > MAX_STATE_BYTES ||
		Buffer.byteLength(text) > maxBytes
	)
		throw new Error("oversized gateway write");
	const target = gatewayPath(path);
	mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
	gatewayPath(target);
	try {
		readGatewayBytes(target, maxBytes);
	} catch (error) {
		if (!missingGatewayFile(error)) throw error;
	}
	atomicWriteFile(target, text);
}

export function plainRecord(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return (
		(proto === Object.prototype || proto === null) &&
		Object.keys(value).every(
			(key) =>
				key !== "__proto__" &&
				key !== "constructor" &&
				key !== "prototype" &&
				!hasControl(key),
		)
	);
}

export function telegramId(value: unknown): string {
	const id = numericId(value);
	return id && Number.isSafeInteger(Number(id)) ? id : "";
}

export function telegramToken(value: unknown): value is string {
	return (
		validToken(value) && /^[1-9][0-9]{0,15}:[A-Za-z0-9_-]{20,100}$/.test(value)
	);
}

export function abortableDelay(
	ms: number,
	signal?: AbortSignal,
): Promise<void> {
	if (!nonNegativeInteger(ms) || ms > 120_000)
		throw new Error("invalid gateway delay");
	if (signal?.aborted) return Promise.resolve();
	return new Promise((resolvePromise) => {
		const finish = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", finish);
			resolvePromise();
		};
		const timer = setTimeout(finish, ms);
		signal?.addEventListener("abort", finish, { once: true });
	});
}

export async function gatewayResponseJson(
	response: Response,
	signal?: AbortSignal,
): Promise<Record<string, unknown>> {
	const reader = response.body?.getReader();
	if (!reader) throw new Error("missing gateway response");
	const abort = () => {
		void reader.cancel().catch(() => undefined);
	};
	signal?.addEventListener("abort", abort, { once: true });
	try {
		const size = response.headers.get("content-length");
		if (
			!response.ok ||
			response.redirected ||
			(size !== null && (!/^\d+$/.test(size) || Number(size) > MAX_BODY_BYTES))
		)
			throw new Error("invalid gateway response");
		const decoder = new TextDecoder("utf-8", { fatal: true });
		let total = 0;
		let raw = "";
		for (;;) {
			signal?.throwIfAborted();
			const { done, value } = await reader.read();
			signal?.throwIfAborted();
			if (done) break;
			total += value.byteLength;
			if (total > MAX_BODY_BYTES) throw new Error("oversized gateway response");
			raw += decoder.decode(value, { stream: true });
		}
		const parsed = safeJson(raw + decoder.decode());
		if (!plainRecord(parsed))
			throw new Error("invalid gateway response object");
		return parsed;
	} catch (error) {
		abort();
		throw error;
	} finally {
		signal?.removeEventListener("abort", abort);
		reader.releaseLock();
	}
}
