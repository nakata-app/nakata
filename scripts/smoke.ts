// Wave-0 proof of life: real provider round-trip against the configured model.
import { createProvider, resolveProviderConfig } from "../src/provider/index.ts";

const cfg = resolveProviderConfig();
console.error(
	`[smoke] provider=${cfg.type} model=${cfg.model} key=${cfg.apiKey ? "SET" : "MISSING"}`,
);
if (!cfg.apiKey) {
	console.error("[smoke] no API key for provider; set DEEPSEEK_API_KEY");
	process.exit(2);
}

const provider = createProvider(cfg);
const provider_out: string[] = [];
let sawDone = false;
for await (const ev of provider.complete({
	model: cfg.model,
	systemPrompt: "You are a terse assistant.",
	messages: [
		{ type: "user", content: "Reply with exactly this and nothing else: SVELKA-WAVE0-OK" },
	],
	tools: [],
	maxTokens: 64,
})) {
	if (ev.type === "thinking" && ev.content) process.stderr.write(`\x1b[2m${ev.content}\x1b[0m`);
	else if (ev.type === "text" && ev.content) {
		provider_out.push(ev.content);
		process.stdout.write(ev.content);
	} else if (ev.type === "done") {
		sawDone = true;
		console.error(
			`\n[smoke] done stop=${ev.stopReason} usage=in:${ev.usage?.input} out:${ev.usage?.output}`,
		);
	} else if (ev.type === "error") {
		console.error(`\n[smoke] ERROR status=${ev.status} ${ev.error}`);
		process.exit(1);
	}
}
const text = provider_out.join("").trim();
console.error(`[smoke] final text: ${JSON.stringify(text)}`);
process.exit(sawDone && text.includes("SVELKA-WAVE0-OK") ? 0 : 3);
