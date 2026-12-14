#!/usr/bin/env bun
// Smoke test: image (vision) content mapping in both provider wires.
// UserMessage.images must become Anthropic base64 image blocks and OpenAI
// image_url data-URI parts; a user turn with no images stays a plain string.
// Pure, no network.

import { toAnthropicMessages } from "../src/provider/anthropic.ts";
import { toOpenAIMessages } from "../src/provider/openai.ts";
import type { ConversationMessage } from "../src/types/core.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

const withImage: ConversationMessage[] = [
	{
		type: "user",
		content: "what is this?",
		images: [{ mediaType: "image/png", data: "QUJD" }],
	},
];
const noImage: ConversationMessage[] = [{ type: "user", content: "hello" }];

// ── Anthropic wire ──
{
	const m = toAnthropicMessages(withImage)[0]!;
	const blocks = Array.isArray(m.content) ? m.content : [];
	const text = blocks.find((b) => b.type === "text") as { text: string } | undefined;
	const img = blocks.find((b) => b.type === "image") as
		| { source: { type: string; media_type: string; data: string } }
		| undefined;
	check("anthropic: content is block array", Array.isArray(m.content) && blocks.length === 2);
	check("anthropic: text block kept", text?.text === "what is this?");
	check("anthropic: image is base64 block", img?.source.type === "base64" && img.source.media_type === "image/png" && img.source.data === "QUJD");

	const plain = toAnthropicMessages(noImage)[0]!;
	check("anthropic: no images -> string content", plain.content === "hello");
}

// ── OpenAI wire ──
{
	const m = toOpenAIMessages(withImage)[0]!;
	const parts = Array.isArray(m.content) ? m.content : [];
	const text = parts.find((p) => (p as { type: string }).type === "text") as { text: string } | undefined;
	const img = parts.find((p) => (p as { type: string }).type === "image_url") as
		| { image_url: { url: string } }
		| undefined;
	check("openai: content is parts array", Array.isArray(m.content) && parts.length === 2);
	check("openai: text part kept", text?.text === "what is this?");
	check("openai: image_url is data-URI", img?.image_url.url === "data:image/png;base64,QUJD");

	const plain = toOpenAIMessages(noImage)[0]!;
	check("openai: no images -> string content", plain.content === "hello");
}

console.error(`\nsmoke-vision-map: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
