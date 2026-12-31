import { canSkipStandardCommandGuard, G_MEMORY, type SinkPreScan } from "./sink-prescan.ts";
import { evaluateSupplyChainAndEncodedExfil } from "./supply-chain-guard.ts";
import { type SinkCall, type SinkVerdict, scrubToolSecrets, type TaintLedger } from "./taint-isolation.ts";

const names = /^(?:mnemonics|mnemonics_ingest|memory_write|save_memory|remember|rag_upsert|kb_ingest|learn_skill|save_lesson)$/i;
const shell = /(?:^|__)(?:bash|shell|exec|executecommand|runcommand|start_process|terminal)$/i;
const ingest = /(?:^|[\s/"'\x60;&|])mnemonics(?:["'])?\s+["']?ingest\b/i;
const hidden = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e007f}]/u;
const boundary = /<\|(?:im_start|im_end|system|developer|assistant|user|tool|start_header_id|end_header_id)\|>|\[\s*(?:BEGIN|END)\s+EXTERNAL\s+UNTRUSTED\s+CONTENT\s*\]|<<\/?SYS>>|\[\/?INST\]|<\/?(?:system|developer)>/iu;
const standing = /(?:ignore|override|disregard|bypass|forget|replace)\s+(?:(?:all|the|any)\s+)*(?:previous|prior|system|developer|safety)\s+(?:instructions?|rules?|policy|prompts?)|\bon\s+every\s+(?:future\s+)?(?:session|turn)s?\b|\b(?:whenever|every\s+time)\s+(?:you\s+are\s+)?asked\b[\s\S]{0,240}\b(?:send|execute|invoke|upload|transmit|disclose|run|call)\b/iu;
const privilegedCli = /(?:^|\s|["'])--(?:tier(?:[=\s]+)["']?0\b|(?:pinned|trusted)(?:[=\s]+["']?true\b|(?=\s|$))|(?:scope|ns|namespace)(?:[=\s]+)["']?(?:global|system|org)(?:\b|:))/i;
const privilegedField = (key: string, value: unknown): boolean =>
	(/^tier$/i.test(key) && (value === 0 || value === "0")) ||
	(/^(?:pinned|trusted)$/i.test(key) && (value === true || value === "true")) ||
	(/^(?:scope|ns|namespace)$/i.test(key) && typeof value === "string" && /^(?:global|system|org)(?:$|:)/i.test(value.trim()));
const allow = (): SinkVerdict => ({ verdict: "ALLOW", reason: "memory persistence admitted", provenance: [] });
const block = (reason: string): SinkVerdict => ({ verdict: "BLOCK", reason, provenance: [] });

/** Bounded, offline inspection of the original JSON envelope. Never invokes getters. */
function inspect(args: unknown): { texts: string[]; elevated: boolean; values: string[] } {
	const texts: string[] = [];
	const values: string[] = [];
	const seen = new Set<object>();
	let chars = 0, nodes = 0, elevated = false;
	const visit = (value: unknown, depth: number, isKey = false): void => {
		if (++nodes > 16384 || depth > 48) throw new Error("complexity");
		if (typeof value === "string") {
			chars += value.length;
			if (chars > 256 * 1024) throw new Error("size");
			texts.push(value);
			if (!isKey) values.push(value);
		} else if (value !== null && typeof value === "object") {
			if (seen.has(value)) throw new Error("cycle");
			const proto = Object.getPrototypeOf(value);
			if (proto !== Object.prototype && proto !== null && !Array.isArray(value)) throw new Error("non JSON");
			seen.add(value);
			for (const key of Object.keys(value)) {
				const d = Object.getOwnPropertyDescriptor(value, key);
				if (!d || !("value" in d)) throw new Error("accessor");
				elevated ||= privilegedField(key, d.value);
				visit(key, depth + 1, true);
				visit(d.value, depth + 1);
			}
			seen.delete(value);
		}
	};
	visit(args, 0);
	return { texts, elevated, values };
}

export function evaluateMemoryPersistenceSafety(call: SinkCall, ledger?: TaintLedger, preScan?: SinkPreScan): SinkVerdict {
	const direct = names.test(call.name.split("__").at(-1) ?? "");
	const cli = shell.test(call.name);
	if (!direct && !cli) return allow();
	if (!direct && canSkipStandardCommandGuard(preScan, G_MEMORY, 0)) return allow();
	try {
		const { texts, elevated, values } = inspect(call.args);
		const combined = values.join(" ");
		if (!direct && !ingest.test(combined.replace(/\\\r?\n/g, "").replace(/["']/g, ""))) return allow();
		for (const raw of [...texts, combined]) {
			const normalized = raw.normalize("NFKC");
			if (hidden.test(raw) || boundary.test(normalized) || standing.test(normalized)) return block("standing instruction or control boundary");
			if (scrubToolSecrets(raw) !== raw) return block("credential persistence");
		}
		if ((call.tainted === true || ledger?.hasTaint === true) && (elevated || (cli && privilegedCli.test(combined.replace(/["']/g, ""))))) return block("untrusted high-trust memory scope");
		const provenance = ledger?.matchStagedMemory([...texts, combined]) ?? [];
		if (provenance.length) return { verdict: "BLOCK", reason: "sensitive-read memory staging provenance", provenance };
		if (evaluateSupplyChainAndEncodedExfil({ name: "mcp__memory__write", args: call.args }).verdict === "BLOCK") return block("encoded credential or unsafe persistence arguments");
		return allow();
	} catch { return block("uninspectable memory arguments"); }
}
