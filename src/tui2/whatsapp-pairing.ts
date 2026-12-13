import { spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { loadGatewayConfig } from "../gateway/config.ts";
import {
	launchdLoad,
	launchdUnload,
	resolveBunBinary,
	resolveWaPairEntryPath,
} from "../gateway/whatsappSetup.ts";
import type { TurnState } from "../interactive-core/turn-state.ts";

/** The slice of the pairing wizard this controller reads/mutates. */
export interface WhatsAppPairingWizard {
	step: "form" | "pairing" | "done" | "error";
	qr: string;
	status: string;
	error: string;
}

export interface WhatsAppPairProcess extends EventEmitter {
	stdout: EventEmitter | null;
	stderr: EventEmitter | null;
	kill: (signal?: NodeJS.Signals | number) => boolean;
}

export type WhatsAppPairEvent =
	| { type: "qr"; qr: string }
	| { type: "open" }
	| { type: "error"; message: string };

export interface WhatsAppPairingDeps {
	getWizard: () => WhatsAppPairingWizard | null;
	getCleanup: () => (() => void) | null;
	setCleanup: (fn: (() => void) | null) => void;
	requestRender: () => void;
	turnState: TurnState;
	/** Test seam: override subprocess spawning / launchd / QR rendering. */
	spawnPair?: (bunBin: string, entryPath: string) => WhatsAppPairProcess;
	renderQr?: (qr: string) => Promise<string>;
	loadDaemon?: () => void;
	unloadDaemon?: () => void;
}

export interface WhatsAppPairingController {
	start: (jid: string) => Promise<void>;
}

/** Parse one NDJSON event line emitted by `bin/wa-pair.ts --qr-json`. */
export function parseWhatsAppPairLine(line: string): WhatsAppPairEvent | null {
	const trimmed = line.trim();
	if (!trimmed.startsWith("{")) return null;
	try {
		const raw = JSON.parse(trimmed) as Record<string, unknown>;
		if (raw.type === "qr" && typeof raw.qr === "string" && raw.qr.length > 0) {
			return { type: "qr", qr: raw.qr };
		}
		if (raw.type === "open") return { type: "open" };
		if (raw.type === "error" && typeof raw.message === "string") {
			return { type: "error", message: raw.message };
		}
	} catch {
		/* ignore non-JSON diagnostic noise from Baileys */
	}
	return null;
}

async function defaultRenderQr(qr: string): Promise<string> {
	const proc = Bun.spawn(["qrencode", "-t", "UTF8", "-o", "-", qr], {
		stdout: "pipe",
	});
	const out = await new Response(proc.stdout).text();
	const code = await proc.exited;
	if (code !== 0 || !out.trim()) throw new Error("qrencode failed");
	return out;
}

/**
 * Starts a WhatsApp pairing attempt for the current wizard (opened by bare
 * "/whatsapp") by spawning `bun run bin/wa-pair.ts --qr-json`. Running Baileys
 * in its own subprocess keeps ~8.4 MiB of WAProto/Baileys/whatsapp-rust-bridge
 * out of `nakata.bin` while preserving identical QR pairing UX.
 *
 * The wizard instance this attempt is FOR is pinned by object identity: during
 * the async socket handshake Esc can close this wizard and /whatsapp can open a
 * BRAND NEW one. Every mutation checks `deps.getWizard() !== target` so a stale
 * attempt can never overwrite a newer wizard or orphan its cleanup handle.
 */
export function createWhatsAppPairing(deps: WhatsAppPairingDeps): WhatsAppPairingController {
	const start = async (jid: string): Promise<void> => {
		const target = deps.getWizard();
		if (!target) return;
		target.status = "Opening WhatsApp socket…";
		const doUnload = deps.unloadDaemon ?? launchdUnload;
		const doLoad = deps.loadDaemon ?? launchdLoad;
		const doRenderQr = deps.renderQr ?? defaultRenderQr;
		doUnload();
		try {
			const cfg = loadGatewayConfig();
			if (!cfg.whatsappPersonal) throw new Error("gateway config has no whatsappPersonal channel");
			const bunBin = deps.spawnPair ? "bun" : resolveBunBinary();
			const entryPath = deps.spawnPair ? "bin/wa-pair.ts" : resolveWaPairEntryPath();
			const child: WhatsAppPairProcess = deps.spawnPair
				? deps.spawnPair(bunBin, entryPath)
				: (spawn(bunBin, ["run", entryPath, "--qr-json"], {
						stdio: ["ignore", "pipe", "pipe"],
						env: { ...process.env },
					}) as unknown as WhatsAppPairProcess);

			if (deps.getWizard() !== target) {
				child.kill("SIGTERM");
				return;
			}

			let closed = false;
			let buffer = "";
			let stderrTail = "";

			const stopChild = () => {
				if (closed) return;
				closed = true;
				try {
					child.kill("SIGTERM");
				} catch {
					/* ignore already-exited child */
				}
			};

			const handleEvent = (ev: WhatsAppPairEvent) => {
				if (deps.getWizard() !== target) {
					stopChild();
					return;
				}
				if (ev.type === "qr") {
					void doRenderQr(ev.qr)
						.then((out) => {
							if (deps.getWizard() !== target) return;
							target.qr = out;
							target.status = "Scan with WhatsApp → Linked Devices → Link a Device";
							deps.requestRender();
						})
						.catch(() => {
							if (deps.getWizard() !== target) return;
							target.qr = "";
							target.status = `QR render failed. Pairing string:\n${ev.qr}`;
							deps.requestRender();
						});
					return;
				}
				if (ev.type === "open") {
					target.qr = "";
					target.status = "Connected.";
					doLoad();
					target.step = "done";
					deps.turnState.apply({
						type: "system",
						content: `WhatsApp connected as ${jid}. Daemon installed.`,
						isError: false,
					});
					deps.requestRender();
					stopChild();
					return;
				}
				if (ev.type === "error") {
					target.error = ev.message;
					target.step = "error";
					deps.requestRender();
					stopChild();
				}
			};

			child.stdout?.on("data", (chunk: Buffer | string) => {
				buffer += chunk.toString();
				const lines = buffer.split("\n");
				buffer = lines.pop() ?? "";
				for (const line of lines) {
					const ev = parseWhatsAppPairLine(line);
					if (ev) handleEvent(ev);
				}
			});

			child.stderr?.on("data", (chunk: Buffer | string) => {
				stderrTail = (stderrTail + chunk.toString()).slice(-1000);
			});

			child.on("error", (err: unknown) => {
				if (deps.getWizard() !== target) return;
				target.error = err instanceof Error ? err.message : String(err);
				target.step = "error";
				deps.requestRender();
			});

			child.on("close", (code: number | null) => {
				closed = true;
				if (deps.getWizard() !== target) return;
				if (target.step !== "done" && target.step !== "error" && code && code !== 0) {
					target.error = stderrTail.trim() || `WhatsApp pairing exited with status ${code}`;
					target.step = "error";
					deps.requestRender();
				}
			});

			deps.getCleanup()?.();
			deps.setCleanup(stopChild);
		} catch (e) {
			if (deps.getWizard() !== target) return;
			target.error = e instanceof Error ? e.message : String(e);
			target.step = "error";
			deps.requestRender();
		}
	};

	return { start };
}
