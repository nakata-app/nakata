// Diagnostic: find sessions whose OpenAI message sequence is INVALID even AFTER
// sanitizeToolPairing. Reproduces the exact API rule the 400 enforces:
//   a role:"tool" message must immediately follow an assistant-with-tool_calls
//   (or another tool message), and its tool_call_id must be in that assistant's
//   tool_calls. Anything else => "Messages with role 'tool' must be a response
//   to a preceding message with 'tool_calls'."

import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sanitizeToolPairing, toOpenAIMessages } from "../src/provider/openai.ts";
import type { ConversationMessage } from "../src/types/core.ts";

type OAIMsg = { role: string; tool_calls?: { id: string }[]; tool_call_id?: string };

// Returns list of violation descriptions for an OpenAI message array.
function validate(msgs: OAIMsg[]): string[] {
	const bad: string[] = [];
	for (let i = 0; i < msgs.length; i++) {
		const m = msgs[i];
		if (m.role !== "tool") continue;
		// walk back over contiguous tool messages to the owning assistant
		let j = i - 1;
		while (j >= 0 && msgs[j].role === "tool") j--;
		const owner = j >= 0 ? msgs[j] : undefined;
		if (!owner || owner.role !== "assistant" || !owner.tool_calls || owner.tool_calls.length === 0) {
			bad.push(`#${i} tool(${m.tool_call_id}) has no preceding assistant-with-tool_calls`);
			continue;
		}
		if (!owner.tool_calls.some((tc) => tc.id === m.tool_call_id)) {
			bad.push(`#${i} tool(${m.tool_call_id}) id not in owner assistant #${j}'s tool_calls`);
		}
	}
	return bad;
}

function readJsonl(path: string): ConversationMessage[] {
	const out: ConversationMessage[] = [];
	for (const line of readFileSync(path, "utf8").split("\n")) {
		const t = line.trim();
		if (!t) continue;
		try {
			const o = JSON.parse(t);
			if (o && typeof o === "object" && "type" in o) out.push(o as ConversationMessage);
		} catch {}
	}
	return out;
}

const root = join(homedir(), ".svelka", "projects");
const projects = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());

let scanned = 0;
let dirtyRaw = 0;
let dirtyAfter = 0;
const culprits: string[] = [];

for (const p of projects) {
	const dir = join(root, p.name);
	let files: string[];
	try { files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")); } catch { continue; }
	for (const f of files) {
		const path = join(dir, f);
		let msgs: ConversationMessage[];
		try { msgs = readJsonl(path); } catch { continue; }
		if (msgs.length === 0) continue;
		scanned++;

		const rawViol = validate(toOpenAIMessages(msgs) as OAIMsg[]);
		const sanViol = validate(toOpenAIMessages(sanitizeToolPairing(msgs)) as OAIMsg[]);

		if (rawViol.length > 0) dirtyRaw++;
		if (sanViol.length > 0) {
			dirtyAfter++;
			culprits.push(`\n  BUG: ${path}\n    raw=${rawViol.length} afterSanitize=${sanViol.length}`);
			for (const v of sanViol.slice(0, 4)) culprits.push(`      ${v}`);
		}
	}
}

console.error(`scanned ${scanned} sessions`);
console.error(`  dirty BEFORE sanitize: ${dirtyRaw}`);
console.error(`  dirty AFTER  sanitize: ${dirtyAfter}  <-- these still 400`);
if (culprits.length) console.error(culprits.join("\n"));
else console.error("  (sanitizer fully cleans every stored session)");
