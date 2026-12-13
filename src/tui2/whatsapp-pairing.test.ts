import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTurnState } from "../interactive-core/turn-state.ts";
import {
	createWhatsAppPairing,
	parseWhatsAppPairLine,
	type WhatsAppPairingWizard,
	type WhatsAppPairProcess,
} from "./whatsapp-pairing.ts";

function makeFakeChild() {
	const stdout = new EventEmitter();
	const stderr = new EventEmitter();
	const killed: Array<string | number | undefined> = [];
	const child = Object.assign(new EventEmitter(), {
		stdout,
		stderr,
		kill(sig?: NodeJS.Signals | number) {
			killed.push(sig);
			return true;
		},
	}) as WhatsAppPairProcess;
	return { child, stdout, stderr, killed };
}

function withGatewayConfig<T>(fn: () => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), "nakata-wa-pair-test-"));
	const cfgPath = join(dir, "gateway.json");
	writeFileSync(
		cfgPath,
		JSON.stringify({
			channels: { whatsappPersonal: { profile: "wp", allowFrom: ["905001112233@s.whatsapp.net"] } },
		}),
	);
	const prev = process.env.SVELKA_CHANNEL_GATEWAY_CONFIG;
	process.env.SVELKA_CHANNEL_GATEWAY_CONFIG = cfgPath;
	return fn().finally(() => {
		if (prev === undefined) delete process.env.SVELKA_CHANNEL_GATEWAY_CONFIG;
		else process.env.SVELKA_CHANNEL_GATEWAY_CONFIG = prev;
		rmSync(dir, { recursive: true, force: true });
	});
}

describe("whatsapp-pairing subprocess bridge", () => {
	test("parseWhatsAppPairLine handles qr, open, error, and ignores non-JSON noise", () => {
		expect(parseWhatsAppPairLine('{"type":"qr","qr":"abc"}')).toEqual({ type: "qr", qr: "abc" });
		expect(parseWhatsAppPairLine('{"type":"open"}')).toEqual({ type: "open" });
		expect(parseWhatsAppPairLine('{"type":"error","message":"boom"}')).toEqual({
			type: "error",
			message: "boom",
		});
		expect(parseWhatsAppPairLine("baileys debug log")).toBeNull();
		expect(parseWhatsAppPairLine("{broken json")).toBeNull();
	});

	test("streams QR and open events into target wizard and installs daemon", async () => {
		await withGatewayConfig(async () => {
			const wizard: WhatsAppPairingWizard | null = {
				step: "pairing",
				qr: "",
				status: "",
				error: "",
			};
			let cleanup: (() => void) | null = null;
			let renders = 0;
			let loaded = 0;
			let unloaded = 0;
			const turnState = createTurnState({ maxRows: 50, maxLiveTextBytes: 10_000 });
			const { child, stdout, killed } = makeFakeChild();

			const pairing = createWhatsAppPairing({
				getWizard: () => wizard,
				getCleanup: () => cleanup,
				setCleanup: (fn) => {
					cleanup = fn;
				},
				requestRender: () => {
					renders++;
				},
				turnState,
				spawnPair: () => child,
				renderQr: async (qr) => `[QR:${qr}]`,
				loadDaemon: () => {
					loaded++;
				},
				unloadDaemon: () => {
					unloaded++;
				},
			});

			await pairing.start("905001112233@s.whatsapp.net");
			expect(unloaded).toBe(1);
			stdout.emit("data", '{"type":"qr","qr":"TOKEN1"}\n');
			await new Promise((r) => setTimeout(r, 10));
			expect(wizard.qr).toBe("[QR:TOKEN1]");
			expect(renders).toBeGreaterThanOrEqual(1);

			stdout.emit("data", '{"type":"open"}\n');
			expect(wizard.step).toBe("done");
			expect(loaded).toBe(1);
			expect(killed.length).toBe(1);
		});
	});

	test("stale pairing subprocess never mutates a replaced wizard and kills itself", async () => {
		await withGatewayConfig(async () => {
			const first: WhatsAppPairingWizard = { step: "pairing", qr: "", status: "", error: "" };
			const second: WhatsAppPairingWizard = { step: "pairing", qr: "", status: "fresh", error: "" };
			let active: WhatsAppPairingWizard | null = first;
			let cleanup: (() => void) | null = null;
			const { child, stdout, killed } = makeFakeChild();

			const pairing = createWhatsAppPairing({
				getWizard: () => active,
				getCleanup: () => cleanup,
				setCleanup: (fn) => {
					cleanup = fn;
				},
				requestRender: () => {},
				turnState: createTurnState({ maxRows: 50, maxLiveTextBytes: 10_000 }),
				spawnPair: () => child,
				renderQr: async (qr) => `[QR:${qr}]`,
				loadDaemon: () => {},
				unloadDaemon: () => {},
			});

			await pairing.start("905001112233@s.whatsapp.net");
			// User pressed Esc and opened a brand-new wizard
			active = second;
			stdout.emit("data", '{"type":"error","message":"stale failure"}\n');
			expect(second.step).toBe("pairing");
			expect(second.error).toBe("");
			expect(killed.length).toBe(1);
		});
	});
});
