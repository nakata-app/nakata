#!/usr/bin/env bun
// Smoke: refund-on-failed-render policy (whatsapp-image.ts flushBatch).
// Drives maybeHandleImageGen directly with a fake socket whose media download
// fails, so the render dies in PHASE 1 (upload), kie was never charged, and
// the spent credit MUST be refunded. Proves the rule: no charge → refund.
import { maybeHandleImageGen } from "../src/gateway/whatsapp-image.ts";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

const JID = "905551112233@s.whatsapp.net";

// Fake socket: sendMessage is a no-op sink; there is NO updateMediaMessage and
// the message carries no real media, so baileys.downloadMediaMessage throws.
// That is exactly a PHASE 1 (pre-kie) failure.
const sock = {
	user: { id: "905000000000:1@s.whatsapp.net" },
	async sendMessage() { return { key: { id: "x" } }; },
	async updateMediaMessage() { throw new Error("no media"); },
} as any;

function imgMsg(id: string): any {
	return { key: { remoteJid: JID, fromMe: false, id }, message: { imageMessage: { caption: "imagine neon fox" } } };
}

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate() && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

async function main(): Promise<void> {
	// A fake key so the credentials check does not short-circuit before spend.
	const oldKey = process.env.KIE_API_KEY;
	process.env.KIE_API_KEY = "smoke-test-key";

	let spent = 0;
	let refunded = 0;
	const deps = {
		log: () => {},
		albumWindowMs: 5,
		trySpend: (_jid: string) => { spent++; return { ok: true as const, remaining: 99 }; },
		refund: (_jid: string) => { refunded++; },
	};

	const handled = await maybeHandleImageGen(sock, imgMsg("i1"), JID, deps);
	check("image with 'imagine' caption is handled", handled === true);

	// Wait out the album debounce so flushBatch runs.
	await waitUntil(() => refunded === 1, 5_000);

	check("credit was spent once before the render", spent === 1);
	check("upload failure (kie not charged) refunds the credit", refunded === 1);
	check("net effect is zero credits for a pre-kie failure", spent - refunded === 0);

	if (oldKey === undefined) delete process.env.KIE_API_KEY;
	else process.env.KIE_API_KEY = oldKey;

	console.error(`\nwhatsapp-refund: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

void main();
