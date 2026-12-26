import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface LoraResult {
	spoken: string;
	error: string | null;
	session_id: string;
}

/** Only the explicitly selected TUI owns this loopback bridge. No model or mic here. */
export function startLoraBridge(options: {
	available: () => boolean;
	session: () => string;
	command: (text: string) => Promise<LoraResult>;
	port?: number;
	file?: string;
}) {
	const file = options.file ?? process.env.SVELKA_LORA_BRIDGE_FILE ?? join(homedir(), ".svelka", "lora-bridge.json");
	const token = randomBytes(32).toString("hex");
	const requests = new Map<string, { text: string; result: Promise<LoraResult> }>();
	let pending = false;
	let stopped = false;
	const cancels = new Set<() => void>();
	const failure = (error: string): LoraResult => ({ spoken: error, error, session_id: options.session() });
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: options.port ?? Number(process.env.SVELKA_LORA_BRIDGE_PORT ?? 5011),
		idleTimeout: 0,
		maxRequestBodySize: 32_768,
		async fetch(req) {
			if (req.headers.get("authorization") !== `Bearer ${token}`) return new Response("Unauthorized", { status: 401 });
			const path = new URL(req.url).pathname;
			if (path === "/status" && req.method === "GET") return Response.json({ engine: "svelka", session_id: options.session(), busy: pending || !options.available() });
			if (path !== "/command" || req.method !== "POST") return new Response("Not found", { status: 404 });
			let body: { text?: unknown; request_id?: unknown };
			try { body = await req.json(); } catch { return Response.json(failure("Invalid request."), { status: 400 }); }
			if (!body || typeof body.text !== "string" || !body.text.trim() || body.text.length > 16_000 || typeof body.request_id !== "string" || !body.request_id || body.request_id.length > 200) {
				return Response.json(failure("Invalid command or request ID."), { status: 400 });
			}
			const text = body.text.trim();
			const previous = requests.get(body.request_id);
			if (previous) {
				if (previous.text !== text) return Response.json(failure("The same request ID was used for a different command."), { status: 409 });
				return Response.json({ engine: "svelka", ...await previous.result });
			}
			if (stopped || pending || !options.available()) return Response.json(failure("Nakata is busy. This command was not run; try again when the current task finishes."), { status: 409 });
			// Keep every accepted id for this bridge lifetime: eviction could replay an action.
			if (requests.size >= 2000) return Response.json(failure("The voice session is full. Use /voice off, then turn voice on again."), { status: 409 });
			pending = true;
			let cancelRequest: () => void = () => {};
			const result = new Promise<LoraResult>((resolve) => {
				cancelRequest = () => resolve(failure("The Lora connection closed. Check Nakata for the result of any task already started."));
				cancels.add(cancelRequest);
				Promise.resolve().then(() => options.command(text)).then(resolve, () => resolve(failure("Nakata could not complete the command. Check the session.")));
			}).finally(() => { pending = false; cancels.delete(cancelRequest); });
			requests.set(body.request_id, { text, result });
			return Response.json({ engine: "svelka", ...await result });
		},
	});
	const url = `http://127.0.0.1:${server.port}`;
	try {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, JSON.stringify({ url, token }), { mode: 0o600 });
		chmodSync(file, 0o600);
	} catch (error) { server.stop(true); throw error; }
	return {
		url,
		stop() {
			stopped = true;
			for (const cancelRequest of [...cancels]) cancelRequest();
			server.stop();
			try { if (JSON.parse(readFileSync(file, "utf8")).token === token) rmSync(file); } catch { /* already removed */ }
		},
	};
}
