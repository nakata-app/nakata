// Tor circuit rotation over the control port (SIGNAL NEWNYM).
//
// A single exit relay can be correlated across a whole campaign; forcing a
// fresh circuit before a run breaks that link. Written against the Tor control
// protocol directly (no netcat, no external client) so the dependency surface
// stays at what OPSEC already ships with.

import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import { OpsecError } from "./opsec.ts";

export type TorControl = {
	host: string;
	port: number;
	/** CookieAuthentication file path; null = no auth (ControlPort without auth). */
	cookiePath: string | null;
};

/** Parse SVELKA_OPSEC_CONTROL (host:port) and SVELKA_OPSEC_CONTROL_COOKIE. */
export function torControlFromEnv(env: Record<string, string | undefined>): TorControl | null {
	const raw = env.SVELKA_OPSEC_CONTROL?.trim();
	if (!raw) return null;
	const [host, portText] = raw.split(":");
	const port = Number(portText);
	if (!host || !Number.isInteger(port) || port <= 0) {
		throw new OpsecError("proxy", `SVELKA_OPSEC_CONTROL must be host:port, got ${raw}`);
	}
	return { host, port, cookiePath: env.SVELKA_OPSEC_CONTROL_COOKIE?.trim() || null };
}

type LineReader = { next: () => Promise<string>; send: (line: string) => void; close: () => void };

function openControl(control: TorControl, timeoutMs: number): Promise<LineReader> {
	return new Promise((resolve, reject) => {
		const socket = connect({ host: control.host, port: control.port });
		const buffered: string[] = [];
		let waiter: ((line: string) => void) | null = null;
		let failure: Error | null = null;
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new OpsecError("proxy", `tor control port ${control.host}:${control.port} timed out`));
		}, timeoutMs);

		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			for (const line of chunk.split("\r\n")) {
				if (!line) continue;
				if (waiter) {
					const resume = waiter;
					waiter = null;
					resume(line);
				} else buffered.push(line);
			}
		});
		socket.on("error", (error) => {
			failure = error;
			clearTimeout(timer);
			if (waiter) {
				const resume = waiter;
				waiter = null;
				resume(`500 ${error.message}`);
			} else reject(new OpsecError("proxy", `tor control ${control.host}:${control.port}: ${error.message}`));
		});
		socket.on("connect", () => {
			clearTimeout(timer);
			resolve({
				send: (line: string) => socket.write(`${line}\r\n`),
				next: () => new Promise<string>((done) => {
					const ready = buffered.shift();
					if (ready) return done(ready);
					if (failure) return done(`500 ${failure.message}`);
					waiter = done;
				}),
				close: () => socket.destroy(),
			});
		});
	});
}

async function expectOk(reader: LineReader, action: string): Promise<void> {
	const line = await reader.next();
	if (!line.startsWith("250")) throw new OpsecError("proxy", `tor control ${action} failed: ${line}`);
}

/**
 * Ask Tor for a brand-new circuit (new exit IP).
 * settleMs: Tor rate-limits NEWNYM ("delaying by N second(s)") and during
 * that window new CONNECTs can fail; wait out the window before traffic.
 */
export async function renewCircuit(control: TorControl, timeoutMs = 10_000, settleMs = 10_000): Promise<void> {
	const reader = await openControl(control, timeoutMs);
	try {
		if (control.cookiePath) {
			// CookieAuth expects the file's bytes as hex.
			const cookie = (await readFile(control.cookiePath)).toString("hex");
			reader.send(`AUTHENTICATE ${cookie}`);
		} else reader.send("AUTHENTICATE");
		await expectOk(reader, "AUTHENTICATE");
		reader.send("SIGNAL NEWNYM");
		await expectOk(reader, "SIGNAL NEWNYM");
		reader.send("QUIT");
		await expectOk(reader, "QUIT");
	} finally {
		reader.close();
	}
	if (settleMs > 0) await new Promise((done) => setTimeout(done, settleMs));
}
