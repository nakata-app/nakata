import { expect, test } from "bun:test";
import { extractJsonCandidates, extractJsonValue } from "./extract-json.ts";

function referenceExtractJsonCandidates(text: string): unknown[] {
	const t0 = text.replace(/<think>[\s\S]*?<\/think>/g, "");
	const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t0);
	if (fence?.[1]) {
		try {
			return [JSON.parse(fence[1].trim())];
		} catch {
			// fall through
		}
	}
	const t = t0.trim();
	try {
		return [JSON.parse(t)];
	} catch {
		// fall through
	}
	const out: unknown[] = [];
	let i = 0;
	while (i < t.length) {
		const open = t[i];
		if (open !== "{" && open !== "[") {
			i++;
			continue;
		}
		const close = open === "{" ? "}" : "]";
		let depth = 0;
		let inStr = false;
		let esc = false;
		let end = -1;
		for (let j = i; j < t.length; j++) {
			const c = t[j]!;
			if (inStr) {
				if (esc) esc = false;
				else if (c === "\\") esc = true;
				else if (c === '"') inStr = false;
				continue;
			}
			if (c === '"') inStr = true;
			else if (c === open) depth++;
			else if (c === close) {
				depth--;
				if (depth === 0) {
					end = j;
					break;
				}
			}
		}
		if (end === -1) {
			i++;
			continue;
		}
		try {
			out.push(JSON.parse(t.slice(i, end + 1)));
		} catch {
			// skip
		}
		i = end + 1;
	}
	return out;
}

test("extractJsonCandidates matches reference behavior across edge and nested cases", () => {
	const cases = [
		'{"a":1}',
		'  [1, {"b": [2, 3]}]  ',
		'<think>{"wrong":1}</think>Here is ```json\n{"ok":true}\n```',
		"<think>unclosed reasoning {\"ok\":2}",
		"<think>a</think>mid<think>b</think>{\"c\":3}",
		"```json\nnot json\n``` fallback {\"x\":1} and [2,3]",
		'{ { "ok": 1 }',
		'[ [ 1, 2 ]',
		'"quote before { "ok": 9 }',
		'{"escaped":"a\\"b}c","nested":{"k":"v"}} trailing {"last":true}',
		'{"a":"x","b":1} {"c":"y"}',
		"{{{[[[{\"valid\":1}]]]}}}",
		'{"a{"a{"ok":1}',
		"```only one fence {\"z\":4}",
		"no json at all",
		"",
	];
	for (const input of cases) {
		expect(extractJsonCandidates(input)).toEqual(referenceExtractJsonCandidates(input));
	}
	expect(extractJsonValue('prefix {"a":1} {"b":2}')).toEqual({ b: 2 });
});

test("extractJsonCandidates handles adversarial unclosed think/brace/bracket/quote inputs in linear time", () => {
	const t0 = performance.now();
	expect(extractJsonCandidates("<think>x".repeat(12500))).toEqual([]);
	expect(extractJsonCandidates("<think>x".repeat(12500) + "</think>{\"ok\":1}")).toEqual([{ ok: 1 }]);
	expect(extractJsonCandidates("{a:".repeat(15000))).toEqual([]);
	expect(extractJsonCandidates("[a,".repeat(15000))).toEqual([]);
	expect(extractJsonCandidates("{a:".repeat(15000) + '{"ok":1}')).toEqual([{ ok: 1 }]);
	expect(extractJsonCandidates('{"a'.repeat(15000))).toEqual([]);
	expect(extractJsonCandidates('{"a'.repeat(15000) + '{"ok":1}')).toEqual([{ ok: 1 }]);
	expect(performance.now() - t0).toBeLessThan(500);
});
