// Gerçek Wire ikilisi, iki gerçek soket dinleyicisi: üretimdeki singleton akışını doğrular.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWireBin } from "../src/tools/wire-bin.ts";

// Use the same capability-checked binary resolver as the production runtime.


// HTTP Wire needs a real relay: port 0 is valid for a *listening socket*,
// not as the Wire client's request URL. Reserve a loopback port for the relay;
// the installed Unix-socket Wire needs no HTTP server or live-user relay.
async function reserveLoopbackPort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
	return address.port;
}

if (!process.argv.includes("--isolated")) {
	const home = mkdtempSync(join(tmpdir(), "wire-runtime-"));
	let relay: ReturnType<typeof Bun.spawn> | undefined;
	try {
		// The resolver's last resort may name a home-relative path that an isolated
		// HOME (test batteries) never created; fall back to PATH before spawning.
		const resolved = resolveWireBin();
		const binary = existsSync(resolved) ? resolved : Bun.which("wire") ?? resolved;
		const port = await reserveLoopbackPort();
		const http = `http://127.0.0.1:${port}`;
		// Decide by probing the installed binary, not by build type: a real HTTP
		// relay serves the port; the socket-only Wire prints "relay yok" to stderr
		// and exits 0 without listening — that combination means "spawn nothing".
		const relayProbe = Bun.spawnSync([binary, "relay", "--bind", `127.0.0.1:0`], {
			stdout: "pipe", stderr: "pipe", timeout: 3000,
		});
		const relayYok = (relayProbe.stdout.toString() + relayProbe.stderr.toString()).includes("relay yok");
		const _hasHttpRelay = !relayYok;
		const directSocketWire = relayYok;
		// The relay CLI surface still varies across installed Wire builds; the help
		// text decides whether --state-dir is available.
		const relayHelp = (() => {
			try {
				return execFileSync(binary, ["relay", "--help"], { encoding: "utf8" });
			} catch {
				return "";
			}
		})();
		if (!directSocketWire) {
			// Relay CLI surface varies across installed Wire builds; pass the private
			// state dir only when this binary advertises it. HOME already isolates the
			// default location either way.
			const relayArgs = [binary, "relay", "--bind", `127.0.0.1:${port}`];
			if (relayHelp.includes("--state-dir")) relayArgs.push("--state-dir", join(home, "relay"));
			relay = Bun.spawn(relayArgs, {
				env: { ...process.env, HOME: home }, stdout: "ignore", stderr: "inherit",
			});
			let listening = false;
			for (let i = 0; i < 100; i++) {
				try {
					await fetch(`${http}/health`, { signal: AbortSignal.timeout(250) });
					listening = true;
					break;
				} catch { await Bun.sleep(50); }
			}
			assert.ok(listening, "isolated Wire relay failed to listen on loopback");
		}
		const child = Bun.spawn([process.execPath, import.meta.path, "--isolated"], {
			env: { ...process.env, HOME: home, SVELKA_RUNTIME_HOME: home,
				SVELKA_WIRE_BIN: binary, SVELKA_WIRE_TEST_RELAY: http,
				SVELKA_WIRE_ALLOWED_SENDERS: "" }, stdout: "inherit", stderr: "inherit",
		});
		process.exitCode = await child.exited;
	} finally {
		relay?.kill();
		if (relay) await relay.exited;
		rmSync(home, { recursive: true, force: true });
	}
} else {
	const home = process.env.HOME!;
	const binary = process.env.SVELKA_WIRE_BIN!;
	mkdirSync(join(home, ".svelka"), { recursive: true });
	writeFileSync(join(home, ".svelka/agent-policy.yaml"), "rate_limit_per_min: 200\nmax_message_size: 65536\nauto_trust_localhost: true\nallow_list: []\ndeny_list: []\n");
	const http = process.env.SVELKA_WIRE_TEST_RELAY;
	assert.ok(http && /^http:\/\/127\.0\.0\.1:\d+$/u.test(http), "expected isolated loopback relay");
	const waitFor = async (name: string, check: () => boolean | Promise<boolean>) => {
		for (let i = 0; i < 100; i++) { if (await check()) return; await Bun.sleep(50); }
		throw new Error(`Yerel Wire zaman aşımı: ${name}; ${JSON.stringify(singleton.wireListenerStatus())}`);
	};
	const singleton = await import("../src/tools/wire-listener-singleton.ts");
	const { WireListener } = await import("../src/tools/wire-listener.ts");
	const { sendDurable } = await import("../src/tools/wire-outbox.ts");
	const { readMessage, readThread } = await import("../src/tools/wire-message-ledger.ts");
	let sender: InstanceType<typeof WireListener> | undefined;
	try {
		const delivered: Array<{ id?: string; text: string }> = [];
		singleton.setWireInboundHandler((message) => delivered.push(message));
		const receiver = singleton.startWireListener(http);
		const wire = (args: string[]) => execFileSync(binary, args, { encoding: "utf8", timeout: 5000 }).trim();
		const from = wire(["init", "--hostname", "runtime-sender"]).match(/Agent:\s*([0-9a-f]+)/i)?.[1];
		assert.ok(from);
		wire(["register", "--id", from, "--relay", http]);
		sender = new WireListener({ agent: from, relay: http });
		sender.start();
		// JSON dinleyici boşta banner basmaz; bağlantıyı relay'in online tablosundan doğrula.
		await waitFor("listeners", () => {
			// discover() proves registration only; it does not prove either
			// listener's socket has finished connecting. Wait for both ready
			// banners before testing the first durable delivery.
			const peers = wire(["discover", "--relay", http]);
			return peers.includes(from) &&
				peers.includes(receiver) &&
				sender?.getStatus().status === "listening" &&
				singleton.wireListenerStatus().status === "listening";
		});
		const sent = await sendDurable({ from, to: receiver, message: "yerel yaşam döngüsü testi", relay: http });
		assert.equal(sent.state, "transport_delivered", `sendDurable state=${sent.state} attempts=${sent.attempts} id=${sent.id} error=${sent.error ?? "none"}`);
		await waitFor("direct push", () => delivered.some((message) => message.id === sent.id));
		assert.equal(singleton.hasPendingWireRequest(), false);
		assert.equal(singleton.wireListenerStatus().queued, 0);
		assert.equal(readMessage(sent.id)?.state, "working");
		assert.equal(sender.takeReply(receiver, sent.id), null);
		const targets = singleton.takeWireReplyTargets();
		assert.deepEqual(targets, [{ to: from, correlationId: sent.id }]);
		const reply = await sendDurable({ from: receiver, to: targets[0]!.to, replyTo: targets[0]!.correlationId, msgType: "reply", message: "doğrulanan sonuç", relay: http });
		assert.equal(reply.state, "transport_delivered");
		assert.equal(readMessage(sent.id)?.state, "answered");
		assert.equal(readThread(sent.id)?.resolved, true);
		await waitFor("reply", () => sender!.peek().some((m) => m.text === "doğrulanan sonuç"));
		assert.equal(sender.takeReply(receiver, sent.id)?.text, "doğrulanan sonuç");
		console.log("PASS: soket → singleton → working → gerçek yanıt → answered; ACK cevap sayılmadı");
	} finally {
		sender?.stop();
		singleton.stopWireListener();
	}
}
