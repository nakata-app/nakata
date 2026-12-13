#!/usr/bin/env bun
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadGatewayConfig } from "../src/gateway/config.ts";
import { controlCommand } from "../src/gateway/control-command.ts";
import { GatewayCore } from "../src/gateway/core.ts";
import { GatewayStore } from "../src/gateway/store.ts";
import type { GatewayRunner, WhatsAppPersonalConfig } from "../src/gateway/types.ts";
import type { StyleBook,
	WAMessage,
	WASocket,} from "../src/gateway/whatsapp-personal.ts";
import {
	buildStylePrimer,
	extractText,
	loadBook,
	outboxContent,
	recordSample,
	runWhatsAppPersonal,
	shouldProcess,
} from "../src/gateway/whatsapp-personal.ts";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

const root = join(tmpdir(), `svelka-wa-personal-${process.pid}-${Date.now()}`);
mkdirSync(root, { recursive: true });

function fakeRunner(opts: { fail?: boolean } = {}): GatewayRunner & { calls: Array<{ profile: string; text: string }> } {
	const calls: Array<{ profile: string; text: string }> = [];
	return {
		calls,
		async run(profile, text, sessionId) {
			calls.push({ profile, text });
			return opts.fail
				? { ok: false, result: "", sessionId: sessionId ?? "err", error: "boom" }
				: { ok: true, result: `reply:${text}`, sessionId: sessionId ?? `session-${calls.length}` };
		},
	};
}

function fakeSocket(): {
	sock: WASocket;
	sent: Array<{ jid: string; text: string }>;
	emitUpsert: (u: { type: string; messages: WAMessage[] }) => Promise<void>;
	emitConnection: (u: unknown) => void;
	emitHistory: (u: { messages?: WAMessage[] }) => Promise<void>;
} {
	const handlers: Record<string, ((u: unknown) => unknown) | undefined> = {};
	const sent: Array<{ jid: string; text: string }> = [];
	let sentSeq = 0;
	const sock: WASocket = {
		ev: { on: (event: string, cb: (...a: unknown[]) => unknown) => { handlers[event] = cb; } } as WASocket["ev"],
		async sendMessage(jid, content) {
			sent.push({ jid, text: (content as { text?: string }).text ?? "" });
			return { key: { id: `bot-${++sentSeq}` } };
		},
	};
	return {
		sock,
		sent,
		emitUpsert: async (u) => { await handlers["messages.upsert"]?.(u); },
		emitConnection: (u) => { handlers["connection.update"]?.(u); },
		emitHistory: async (u) => { await handlers["messaging-history.set"]?.(u); },
	};
}

function fromMeMsg(jid: string, id: string, text: string): WAMessage {
	return { key: { remoteJid: jid, fromMe: true, id }, message: { conversation: text } };
}

function textMsg(jid: string, id: string, text: string, fromMe = false): WAMessage {
	return { key: { remoteJid: jid, fromMe, id }, message: { conversation: text } };
}

const ALLOWED = "905551112233@s.whatsapp.net";
const STRANGER = "905559998877@s.whatsapp.net";

async function main(): Promise<void> {
	// Pure gates.
	{
		const allow = new Set([ALLOWED]);
		check("extractText reads conversation text", extractText(textMsg(ALLOWED, "1", "hi")) === "hi");
		check("extractText reads extended text", extractText({ key: {}, message: { extendedTextMessage: { text: "yo" } } }) === "yo");
		check("extractText returns null for no text", extractText({ key: {}, message: {} }) === null);
		check("shouldProcess accepts allow-listed sender", shouldProcess(textMsg(ALLOWED, "1", "hi"), allow).ok);
		check("shouldProcess rejects our own message", !shouldProcess(textMsg(ALLOWED, "1", "hi", true), allow).ok);
		check("shouldProcess rejects stranger", !shouldProcess(textMsg(STRANGER, "1", "hi"), allow).ok);
		check("shouldProcess rejects empty text", !shouldProcess(textMsg(ALLOWED, "1", "   "), allow).ok);
		check("shouldProcess rejects missing id", !shouldProcess({ key: { remoteJid: ALLOWED, id: "" }, message: { conversation: "hi" } }, allow).ok);
	}

	// outboxContent: text-only jobs (no media path) send a plain text message.
	{
		check("text-only job produces a text message", outboxContent({ jid: ALLOWED, text: "status update" }).text === "status update");
		let threw = false;
		try { outboxContent({ jid: ALLOWED }); } catch { threw = true; }
		check("job with neither path nor text throws", threw);
		check("path job still ignores a stray text field", (() => {
			const tmpImg = join(root, "probe.txt");
			writeFileSync(tmpImg, "not really media, just probing the branch");
			const content = outboxContent({ jid: ALLOWED, path: tmpImg, text: "should be ignored" });
			return !("text" in content) && "document" in content;
		})());
	}

	// Daemon dispatch through the core.
	{
		const runner = fakeRunner();
		const core = new GatewayCore(new GatewayStore(join(root, "s1.json")), runner);
		const config: WhatsAppPersonalConfig = { profile: "coder", authDir: join(root, "auth"), allowFrom: [ALLOWED] };
		const fake = fakeSocket();
		await runWhatsAppPersonal(core, config, { socketFactory: async () => ({ sock: fake.sock, saveCreds: async () => {} }) });

		await fake.emitUpsert({ type: "notify", messages: [textMsg(ALLOWED, "m1", "hello")] });
		check("allow-listed message dispatched to profile", runner.calls[0]?.profile === "coder" && runner.calls[0]?.text === "hello");
		check("reply sent back to sender", fake.sent[0]?.jid === ALLOWED && fake.sent[0]?.text === "reply:hello");

		await fake.emitUpsert({ type: "notify", messages: [textMsg(STRANGER, "m2", "spam")] });
		check("stranger message never reaches the core", runner.calls.length === 1 && fake.sent.length === 1);

		await fake.emitUpsert({ type: "notify", messages: [textMsg(ALLOWED, "m3", "mine", true)] });
		check("our own message is not answered", runner.calls.length === 1);

		let freeImageCalls = 0;
		const imageFake = fakeSocket();
		await runWhatsAppPersonal(core, config, {
			socketFactory: async () => ({ sock: imageFake.sock, saveCreds: async () => {} }),
			handleFreeImage: async (_sock, text) => {
				if (text?.startsWith("/img")) { freeImageCalls++; return true; }
				return false;
			},
		});
		await imageFake.emitUpsert({ type: "notify", messages: [textMsg(ALLOWED, "img1", "/img red fox")] });
		await imageFake.emitUpsert({ type: "notify", messages: [fromMeMsg(ALLOWED, "img2", "/img blue fox")] });
		check("/img routes from allow-listed and owner messages", freeImageCalls === 2);
		check("/img bypasses the model core", runner.calls.length === 1);
		await imageFake.emitUpsert({ type: "append", messages: [fromMeMsg(ALLOWED, "old-img", "/img old prompt")] });
		check("history append never replays /img", freeImageCalls === 2);

		await fake.emitUpsert({ type: "append", messages: [textMsg(ALLOWED, "m4", "history")] });
		check("history replay (non-notify) is ignored", runner.calls.length === 1);

		// Idempotent redelivery of the same message id returns cached, no double run.
		await fake.emitUpsert({ type: "notify", messages: [textMsg(ALLOWED, "m1", "hello")] });
		check("duplicate message id does not re-run the turn", runner.calls.length === 1);
	}

	// Credit + ban layer through the REAL daemon wiring (not just the module):
	// ban command, full-ignore gate, persistence, and the paid-render spend seam.
	{
		const runner = fakeRunner();
		const core = new GatewayCore(new GatewayStore(join(root, "s-ban.json")), runner);
		const authDir = join(root, "auth-ban");
		const config: WhatsAppPersonalConfig = {
			profile: "coder",
			authDir,
			allowFrom: [ALLOWED],
		};
		let freeImageCalls = 0;
		const fake = fakeSocket();
		await runWhatsAppPersonal(core, config, {
			socketFactory: async () => ({ sock: fake.sock, saveCreds: async () => {} }),
			handleFreeImage: async (_sock, text) => {
				if (text?.startsWith("/img")) { freeImageCalls++; return true; }
				return false;
			},
			imageAlbumWindowMs: 5,
		});

		await fake.emitUpsert({ type: "notify", messages: [fromMeMsg(ALLOWED, "b1", "ban agent")] });
		await fake.emitUpsert({ type: "notify", messages: [textMsg(ALLOWED, "b2", "hello there")] });
		await fake.emitUpsert({ type: "notify", messages: [textMsg(ALLOWED, "b3", "/img red fox")] });
		check("banned chat: text never reaches the core", runner.calls.length === 0);
		check("banned chat: /img is ignored", freeImageCalls === 0);
		const persisted = JSON.parse(readFileSync(join(authDir, "credits.json"), "utf8"));
		check("ban persisted to credits.json", Array.isArray(persisted.banned) && persisted.banned.includes(ALLOWED));

		await fake.emitUpsert({ type: "notify", messages: [fromMeMsg(ALLOWED, "b4", "unban agent")] });
		await fake.emitUpsert({ type: "notify", messages: [textMsg(ALLOWED, "b5", "hello again")] });
		check("unban restores normal handling", runner.calls.length === 1);

		// Owner image gen is UNLIMITED: an owner "imagine" render never spends a
		// daily credit and never hits a limit refusal, no matter how many times.
		// (The fake socket fails the download, which is fine; we only assert that
		// no quota accounting happened.) Requires a fake key so the key check does
		// not short-circuit before the render path runs.
		const oldKey = process.env.KIE_API_KEY;
		process.env.KIE_API_KEY = "smoke-test-key";
		const imgMsg = (id: string): WAMessage => ({
			key: { remoteJid: ALLOWED, fromMe: true, id },
			message: { imageMessage: { caption: "imagine neon fox" } } as never,
		});
		await fake.emitUpsert({ type: "notify", messages: [imgMsg("i1")] });
		await new Promise((r) => setTimeout(r, 50));
		await fake.emitUpsert({ type: "notify", messages: [imgMsg("i2")] });
		await new Promise((r) => setTimeout(r, 50));
		const ledgerAfter = JSON.parse(readFileSync(join(authDir, "credits.json"), "utf8"));
		check("owner render spends NO daily credit (unlimited)", !ledgerAfter.usage?.[ALLOWED]);
		check("owner never gets a limit refusal", !fake.sent.some((s) => s.text.includes("görsel hakkı doldu")));
		if (oldKey === undefined) delete process.env.KIE_API_KEY;
		else process.env.KIE_API_KEY = oldKey;
	}

	// Style learning: pure helpers.
	{
		const book: StyleBook = new Map();
		recordSample(book, fromMeMsg(ALLOWED, "a", "selam nabıyon"), 3);
		recordSample(book, fromMeMsg(ALLOWED, "b", "geliyorum birazdan"), 3);
		recordSample(book, textMsg(ALLOWED, "c", "not mine"), 3); // fromMe=false → ignored
		check("recordSample keeps only owner-sent texts", (book.get(ALLOWED)?.length ?? 0) === 2);
		recordSample(book, fromMeMsg(ALLOWED, "d", "3"), 3);
		recordSample(book, fromMeMsg(ALLOWED, "e", "4"), 3);
		check("recordSample caps at limit keeping newest", book.get(ALLOWED)?.length === 3 && book.get(ALLOWED)?.[2] === "4");
		const primer = buildStylePrimer(["selam nabıyon", "geliyorum"], "bu akşam maç var mı");
		check("primer carries samples and the incoming message", primer.includes("selam nabıyon") && primer.includes("bu akşam maç var mı"));
	}

	// Continuous learning: every turn is primed from the freshest samples, and
	// the owner's live messages keep feeding the book (self-improving).
	{
		const runner = fakeRunner();
		const bookPath = join(root, "book-style.json");
		const core = new GatewayCore(new GatewayStore(join(root, "s-style.json")), runner);
		const config: WhatsAppPersonalConfig = { profile: "wp", authDir: join(root, "auth-style"), allowFrom: [ALLOWED] };
		const fake = fakeSocket();
		await runWhatsAppPersonal(core, config, { socketFactory: async () => ({ sock: fake.sock, saveCreds: async () => {} }), bookPath });

		await fake.emitHistory({ messages: [fromMeMsg(ALLOWED, "h1", "kanka nabıyon"), fromMeMsg(ALLOWED, "h2", "geliyorum abi")] });
		await fake.emitUpsert({ type: "notify", messages: [textMsg(ALLOWED, "in1", "bu akşam maça var mısın")] });
		check("first turn is primed with the owner's real messages", (runner.calls[0]?.text ?? "").includes("kanka nabıyon") && (runner.calls[0]?.text ?? "").includes("bu akşam maça var mısın"));

		// Owner writes a new message live; it must join the book (learning).
		await fake.emitUpsert({ type: "notify", messages: [fromMeMsg(ALLOWED, "own1", "ya çok saçmaydı valla")] });
		await fake.emitUpsert({ type: "notify", messages: [textMsg(ALLOWED, "in2", "napıyosun")] });
		check("every turn is primed (not one-time)", (runner.calls[1]?.text ?? "").includes("kanka nabıyon"));
		check("newly typed owner message improves later primers", (runner.calls[1]?.text ?? "").includes("ya çok saçmaydı valla"));

		check("book is persisted to disk", loadBook(bookPath).get(ALLOWED)?.includes("ya çok saçmaydı valla") === true);
	}

	// Feedback-loop guard: the bot's OWN replies must not be learned as style.
	{
		const runner = fakeRunner();
		const bookPath = join(root, "book-loop.json");
		const core = new GatewayCore(new GatewayStore(join(root, "s-loop.json")), runner);
		const config: WhatsAppPersonalConfig = { profile: "wp", authDir: join(root, "auth-loop"), allowFrom: [ALLOWED] };
		const fake = fakeSocket();
		await runWhatsAppPersonal(core, config, { socketFactory: async () => ({ sock: fake.sock, saveCreds: async () => {} }), bookPath });

		await fake.emitUpsert({ type: "notify", messages: [textMsg(ALLOWED, "q1", "selam")] });
		const botReplyId = "bot-1"; // fakeSocket assigns ids in order
		// The reply echoes back as a fromMe message (as WhatsApp delivers it).
		await fake.emitUpsert({ type: "notify", messages: [fromMeMsg(ALLOWED, botReplyId, "reply:selam")] });
		check("bot's own reply is not recorded into the style book", loadBook(bookPath).get(ALLOWED)?.includes("reply:selam") !== true);
	}

	// Owner control: "stop agent" pauses this chat, "start agent" resumes.
	{
		check("controlCommand classifies pause", controlCommand("stop agent") === "pause" && controlCommand("  Dur Agent ") === "pause");
		check("controlCommand classifies resume", controlCommand("start agent") === "resume" && controlCommand("devam agent") === "resume");
		check("controlCommand ignores a normal message containing stop", controlCommand("lütfen stop demeyi bırak") === null);

		const runner = fakeRunner();
		const core = new GatewayCore(new GatewayStore(join(root, "s-pause.json")), runner);
		const config: WhatsAppPersonalConfig = { profile: "wp", authDir: join(root, "auth-pause"), allowFrom: [ALLOWED] };
		const fake = fakeSocket();
		await runWhatsAppPersonal(core, config, { socketFactory: async () => ({ sock: fake.sock, saveCreds: async () => {} }), bookPath: join(root, "book-pause.json") });

		await fake.emitUpsert({ type: "notify", messages: [textMsg(ALLOWED, "p1", "ilk mesaj")] });
		check("bot replies before pause", runner.calls.length === 1);
		await fake.emitUpsert({ type: "notify", messages: [fromMeMsg(ALLOWED, "cmd1", "stop agent")] });
		await fake.emitUpsert({ type: "notify", messages: [textMsg(ALLOWED, "p2", "cevap verme")] });
		check("paused chat is not answered", runner.calls.length === 1);
		await fake.emitUpsert({ type: "notify", messages: [fromMeMsg(ALLOWED, "cmd2", "start agent")] });
		await fake.emitUpsert({ type: "notify", messages: [textMsg(ALLOWED, "p3", "artık cevap ver")] });
		check("resumed chat is answered again", runner.calls.length === 2);
		check("control commands are not learned as style", loadBook(join(root, "book-pause.json")).get(ALLOWED)?.some((s) => s.includes("agent")) !== true);
	}

	// replyDefault "off": silent until the owner turns a chat on; a contact can
	// turn it off but never on; the self chat is off too (whatsapp-command
	// serves it now, two answerers would reply twice).
	{
		const runner = fakeRunner();
		const core = new GatewayCore(new GatewayStore(join(root, "s-off.json")), runner);
		const config: WhatsAppPersonalConfig = { profile: "wp", authDir: join(root, "auth-off"), allowFrom: [ALLOWED], replyDefault: "off" };
		const fake = fakeSocket();
		(fake.sock as unknown as { user: { id: string } }).user = { id: "905440000000:7@s.whatsapp.net" };
		await runWhatsAppPersonal(core, config, { socketFactory: async () => ({ sock: fake.sock, saveCreds: async () => {} }), bookPath: join(root, "book-off.json") });

		await fake.emitUpsert({ type: "notify", messages: [textMsg(ALLOWED, "o1", "selam")] });
		check("replies off by default: a contact's message is not answered", runner.calls.length === 0);
		await fake.emitUpsert({ type: "notify", messages: [textMsg(ALLOWED, "o2", "start agent")] });
		await fake.emitUpsert({ type: "notify", messages: [textMsg(ALLOWED, "o3", "hadi cevap ver")] });
		check("a contact cannot turn replies on", runner.calls.length === 0);
		await fake.emitUpsert({ type: "notify", messages: [fromMeMsg("905440000000@s.whatsapp.net", "o4", "durum ne")] });
		check("the self chat is off too", runner.calls.length === 0);
		await fake.emitUpsert({ type: "notify", messages: [fromMeMsg(ALLOWED, "o5", "start agent")] });
		await fake.emitUpsert({ type: "notify", messages: [textMsg(ALLOWED, "o6", "simdi?")] });
		check("the owner turns replies on in that chat", runner.calls.length === 1);
		await fake.emitUpsert({ type: "notify", messages: [textMsg(ALLOWED, "o7", "stop agent")] });
		await fake.emitUpsert({ type: "notify", messages: [textMsg(ALLOWED, "o8", "yine?")] });
		check("a contact can turn replies off", runner.calls.length === 1);
		check("the choice persists across restarts", JSON.parse(readFileSync(join(root, "auth-off", "active.json"), "utf8")).length === 0);
	}

	// No history → plain text (falls back to static persona).
	{
		const runner = fakeRunner();
		const core = new GatewayCore(new GatewayStore(join(root, "s-nostyle.json")), runner);
		const config: WhatsAppPersonalConfig = { profile: "wp", authDir: join(root, "auth-nostyle"), allowFrom: [ALLOWED] };
		const fake = fakeSocket();
		await runWhatsAppPersonal(core, config, { socketFactory: async () => ({ sock: fake.sock, saveCreds: async () => {} }), bookPath: join(root, "book-nostyle.json") });
		await fake.emitUpsert({ type: "notify", messages: [textMsg(ALLOWED, "n1", "merhaba")] });
		check("no samples means the prompt is the plain incoming text", runner.calls[0]?.text === "merhaba");
	}

	// Failed turn is not answered blindly.
	{
		const runner = fakeRunner({ fail: true });
		const core = new GatewayCore(new GatewayStore(join(root, "s2.json")), runner);
		const config: WhatsAppPersonalConfig = { profile: "coder", authDir: join(root, "auth2"), allowFrom: [ALLOWED] };
		const fake = fakeSocket();
		await runWhatsAppPersonal(core, config, { socketFactory: async () => ({ sock: fake.sock, saveCreds: async () => {} }) });
		await fake.emitUpsert({ type: "notify", messages: [textMsg(ALLOWED, "f1", "hello")] });
		check("failed turn sends no reply", fake.sent.length === 0);
	}

	// connection.update close classifies logout vs retryable.
	{
		const runner = fakeRunner();
		const core = new GatewayCore(new GatewayStore(join(root, "s3.json")), runner);
		const config: WhatsAppPersonalConfig = { profile: "coder", authDir: join(root, "auth3"), allowFrom: [ALLOWED] };
		let lastReconnect: boolean | undefined;
		let qrSeen = "";
		const fake = fakeSocket();
		await runWhatsAppPersonal(core, config, {
			socketFactory: async () => ({ sock: fake.sock, saveCreds: async () => {} }),
			onClose: (r) => { lastReconnect = r; },
			onQr: (q) => { qrSeen = q; },
		});
		fake.emitConnection({ qr: "PAIR-CODE" });
		check("qr surfaced to caller", qrSeen === "PAIR-CODE");
		fake.emitConnection({ connection: "close", lastDisconnect: { error: { output: { statusCode: 401 } } } });
		check("logout (401) does not reconnect", lastReconnect === false);
		fake.emitConnection({ connection: "close", lastDisconnect: { error: { output: { statusCode: 503 } } } });
		check("transient close reconnects", lastReconnect === true);
	}

	// Config parsing and JID validation.
	{
		const cfgPath = join(root, "gateway.json");
		writeFileSync(cfgPath, JSON.stringify({ channels: { whatsappPersonal: { profile: "coder", allowFrom: [ALLOWED] } } }));
		const cfg = loadGatewayConfig(cfgPath);
		check("config loads whatsappPersonal channel", cfg.whatsappPersonal?.profile === "coder" && cfg.whatsappPersonal.allowFrom[0] === ALLOWED);
		check("authDir defaults under home when omitted", Boolean(cfg.whatsappPersonal?.authDir));

		writeFileSync(cfgPath, JSON.stringify({ channels: { whatsappPersonal: { profile: "coder", allowFrom: ["not-a-jid"] } } }));
		let rejected = false;
		try { loadGatewayConfig(cfgPath); } catch { rejected = true; }
		check("invalid JID in allowFrom is rejected", rejected);

		writeFileSync(cfgPath, JSON.stringify({ channels: { whatsappPersonal: { profile: "coder", allowFrom: [ALLOWED], replyDefault: "off", pairingNumber: "905445450843" } } }));
		const off = loadGatewayConfig(cfgPath).whatsappPersonal;
		check("replyDefault and pairingNumber load", off?.replyDefault === "off" && off.pairingNumber === "905445450843");
		for (const bad of [{ replyDefault: "maybe" }, { pairingNumber: "+90 544" }]) {
			writeFileSync(cfgPath, JSON.stringify({ channels: { whatsappPersonal: { profile: "coder", allowFrom: [ALLOWED], ...bad } } }));
			let badRejected = false;
			try { loadGatewayConfig(cfgPath); } catch { badRejected = true; }
			check(`invalid ${Object.keys(bad)[0]} is rejected`, badRejected);
		}

		writeFileSync(cfgPath, JSON.stringify({ channels: { whatsappPersonal: { profile: "coder", allowFrom: [] } } }));
		let emptyRejected = false;
		try { loadGatewayConfig(cfgPath); } catch { emptyRejected = true; }
		check("empty allowFrom is rejected", emptyRejected);
	}

	rmSync(root, { recursive: true, force: true });
	console.error(`\nsmoke-whatsapp-personal: ${pass} passed, ${fail} failed`);
	if (fail > 0) process.exit(1);
}

await main();
