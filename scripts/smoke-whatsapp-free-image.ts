#!/usr/bin/env bun
import { maybeHandleFreeImage, parseFreeImageCommand } from "../src/gateway/whatsapp-free-image.ts";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

const sent: unknown[] = [];
const sock = {
	async sendMessage(_jid: string, content: unknown) {
		sent.push(content);
		return {};
	},
};

check("parses /img prompt", parseFreeImageCommand(" /IMG red fox ") === "red fox");
check("parses bare /img", parseFreeImageCommand("/img") === "");
check("does not steal /image", parseFreeImageCommand("/image red fox") === null);
check("does not steal normal text", parseFreeImageCommand("img red fox") === null);

const ignored = await maybeHandleFreeImage(sock, "hello", "15559990000@s.whatsapp.net", { log: () => {} });
check("normal text is ignored", ignored === false && sent.length === 0);

const usage = await maybeHandleFreeImage(sock, "/img", "15559990000@s.whatsapp.net", { log: () => {} });
check(
	"bare command returns usage",
	usage === true && (sent[0] as { text?: string }).text?.startsWith("Usage:") === true,
);

sent.length = 0;
let generatedPrompt = "";
let generatedAspect = "";
const handled = await maybeHandleFreeImage(sock, "/img 16:9 a red fox 16:9", "15559990000@s.whatsapp.net", {
	log: () => {},
	generate: async (opts) => {
		generatedPrompt = opts.prompt;
		generatedAspect = opts.aspect ?? "";
		return {
			path: "/tmp/free.png",
			modelLabel: "Flux",
			realModel: "flux",
			provider: "pollinations",
		};
	},
	read: async () => Buffer.from("fake-image"),
});
check("command reaches free Flux with a cleaned prompt", handled && generatedPrompt === "a red fox");
check("repeated aspect tokens are removed and the first selects output", generatedAspect === "16:9");
check("sends progress then image", sent.length === 2 && Buffer.isBuffer((sent[1] as { image?: unknown }).image));
check("uses PNG mimetype", (sent[1] as { mimetype?: string }).mimetype === "image/png");

sent.length = 0;
await maybeHandleFreeImage(sock, "/img failing image", "15559990000@s.whatsapp.net", {
	log: () => {},
	generate: async () => { throw new Error("provider down"); },
});
check("generation failure is returned to WhatsApp", (sent[1] as { text?: string }).text?.includes("provider down") === true);

console.error(`\nsmoke-whatsapp-free-image: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
