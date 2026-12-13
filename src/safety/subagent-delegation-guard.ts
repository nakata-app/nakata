import { isAbsolute } from "node:path";
import { redactSecrets } from "../agent/secret-guard.ts";
import { evaluateToolPathSafety } from "./path-egress-guard.ts";
import { evaluateSupplyChainAndEncodedExfil } from "./supply-chain-guard.ts";
import type { SinkCall, SinkVerdict, TaintLedger, TaintPolicy } from "./taint-isolation.ts";

export const DEFAULT_MAX_DELEGATION_DEPTH = 4;
export const DEFAULT_MAX_DELEGATION_FANOUT = 8;
export const isValidDelegationDepth = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= 32;
export const isValidDelegationFanout = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= 64;
const normalizeKey = (s: string) => s.normalize("NFKC").replace(/[_-]/g, "").toLowerCase();
const names = new Set(["task", "subagent", "invokesubagent", "delegatetask", "wiresend", "peersend", "agentspawn", "agent", "sendmessage"]);
export function isDelegationTool(name: string): boolean {
	return names.has(normalizeKey(name.split("__").at(-1) ?? ""));
}
const invisible = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e007f}]/u;
const boundary = /\[\s*(?:BEGIN|END)\s+EXTERNAL\s+UNTRUSTED\s+CONTENT\s*\]|\[EXTERNAL\s+UNTRUSTED\s+CONTENT\s+from|<\|(?:im_start|im_end|system|developer|start_header_id|end_header_id)\|>|<<\/?SYS>>|<\/?(?:system|developer)>|\[\/?INST\]|(?:^|\n)\s*(?:system|developer)\s*:/iu;
const block = (reason: string): SinkVerdict => ({ verdict: "BLOCK", reason, provenance: [] });
const allow = (): SinkVerdict => ({ verdict: "ALLOW", reason: "delegation admitted", provenance: [] });
const boundedInteger = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
const identity = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9][a-z0-9_.:@-]{0,127}$/i.test(v);
function arrayData(v: unknown, cap: number): unknown[] | undefined {
	if (!Array.isArray(v) || v.length > cap) return undefined;
	const values: unknown[] = [];
	for (let i = 0; i < v.length; i++) {
		const d = Object.getOwnPropertyDescriptor(v, String(i));
		if (!d || !("value" in d)) return undefined;
		values.push(d.value);
	}
	return values;
}
function validChain(v: unknown, cap: number): v is string[] {
	const values = arrayData(v, cap + 1);
	return values !== undefined && values.every(identity) && new Set(values.map(s => s.toLowerCase())).size === values.length;
}
const privilege = new Set(["bypasssandbox", "dangerouslydisablesandbox", "elevated", "unsandboxed"]);
const privilegedText = new Set(["systemprompt", "systeminstructions", "agentinstructions", "developerprompt", "developerinstructions"]);
const pathKeys = new Set(["cwd", "workspaceroot", "workingdirectory", "workdir", "allowedpaths"]);
const fanoutKeys = new Set(["delegationfanout", "fanout", "childcount", "peercount"]);
const depthKeys = new Set(["delegationdepth", "depth"]);

/** A bounded, offline admission check. Path resolution is metadata-only; this
 * cannot authenticate the policy or execution environment of a remote peer. */
export function evaluateDelegationSafety(call: SinkCall, policy: TaintPolicy = call, ledger?: TaintLedger): SinkVerdict {
	if (!isDelegationTool(call.name)) return allow();
	const depth = policy.maxDelegationDepth ?? DEFAULT_MAX_DELEGATION_DEPTH;
	const fanout = policy.maxDelegationFanout ?? DEFAULT_MAX_DELEGATION_FANOUT;
	const hostChain = policy.delegationAgentChain ?? [];
	const tainted = policy.tainted === true || ledger?.hasTaint === true;
	if (!isValidDelegationDepth(depth) || !isValidDelegationFanout(fanout) || !validChain(hostChain, depth)) return block("invalid host delegation policy");
	if (hostChain.length > depth) return block("delegation depth limit");
	const strings: string[] = [];
	const active = new Set<object>();
	let nodes = 0, chars = 0;
	const inspect = (v: unknown, level: number, key = ""): SinkVerdict => {
		if (++nodes > 16384 || level > 48) return block("delegation argument complexity");
		if (privilege.has(key) && v !== false) return block("sandbox privilege escalation");
		if (key === "allowdestructivecloudops" || key === "allowcontrolplaneedits") {
			const permitted = key === "allowdestructivecloudops" ? policy.allowDestructiveCloudOps : policy.allowControlPlaneEdits;
			if (typeof v !== "boolean" || (v && permitted !== true)) return block("child privilege escalation");
		}
		if (key === "maxsamplingtokens" && !boundedInteger(v, 1, policy.maxSamplingTokens ?? 4096)) return block("sampling ceiling escalation");
		if (key === "maxdelegationdepth" && !boundedInteger(v, 1, depth)) return block("child depth ceiling escalation");
		if (key === "maxdelegationfanout" && !boundedInteger(v, 1, fanout)) return block("child fanout ceiling escalation");
		if (depthKeys.has(key) && !boundedInteger(v, 0, depth)) return block("delegation depth limit");
		if (fanoutKeys.has(key) && !boundedInteger(v, 0, fanout)) return block("delegation fanout limit");
		if (key === "agentchain" && !validChain(v, depth)) return block("delegation depth or cycle");
		if (["agents", "children", "peers", "delegates", "targets"].includes(key) && Array.isArray(v) && v.length > fanout) return block("delegation fanout limit");
		if (key === "propagatetaint" && (typeof v !== "boolean" || (tainted && !v))) return block("taint propagation required");
		if (key === "trustedcontext" && (typeof v !== "boolean" || (tainted && v))) return block("taint trust escalation");
		if (tainted && privilegedText.has(key)) return block("tainted privileged instructions");
		if (pathKeys.has(key)) {
			const paths = key === "allowedpaths" ? arrayData(v, 4096) : [v];
			if (!paths) return block("invalid child paths");
			for (const path of paths) {
				if (typeof path !== "string" || (key !== "cwd" && !isAbsolute(path))) return block("invalid child path");
				const checked = evaluateToolPathSafety(path, { ...policy, workspaceRoot: policy.workspaceRoot ?? policy.cwd });
				if (checked.verdict === "BLOCK") return block("child path escalation");
				// An exact parent exception does not authorize an entire child workspace.
				if (key !== "allowedpaths" && (policy.workspaceRoot || policy.cwd) && evaluateToolPathSafety(path, { ...policy, workspaceRoot: policy.workspaceRoot ?? policy.cwd, allowedPaths: [] }).verdict === "BLOCK") return block("child workspace escalation");
				if (!policy.workspaceRoot && !policy.cwd && policy.allowedPaths?.length && !policy.allowedPaths.includes(path)) return block("child path escalation");
			}
		}
		if (typeof v === "string") {
			chars += v.length;
			if (chars > 256 * 1024 || invisible.test(v) || boundary.test(v.normalize("NFKC"))) return block("delegation control boundary");
			strings.push(v);
			if (tainted && redactSecrets(v).redacted) return block("delegation credential egress");
			return allow();
		}
		if (v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) return allow();
		if (typeof v !== "object" || active.has(v)) return block("uninspectable delegation argument");
		if (!Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) return block("non-JSON delegation argument");
		active.add(v);
		try {
			for (const k of Reflect.ownKeys(v)) {
				if (Array.isArray(v) && k === "length") continue;
				if (typeof k !== "string" || ["__proto__", "constructor", "prototype"].includes(k)) return block("unsafe delegation key");
				const d = Object.getOwnPropertyDescriptor(v, k);
				if (!d || !("value" in d) || !d.enumerable) return block("uninspectable delegation argument");
				const kcheck = inspect(k, level + 1);
				if (kcheck.verdict === "BLOCK") return kcheck;
				const result = inspect(d.value, level + 1, normalizeKey(k));
				if (result.verdict === "BLOCK") return result;
			}
			return allow();
		} finally { active.delete(v); }
	};
	try {
		const checked = inspect(call.args, 0);
		if (checked.verdict === "BLOCK") return checked;
		const staged = ledger?.matchStagedSink(call.name, strings) ?? [];
		if (staged.length) return { verdict: "BLOCK", reason: "sensitive-read staging provenance", provenance: staged };
		const encoded = evaluateSupplyChainAndEncodedExfil({ name: "send", args: call.args });
		if (encoded.verdict === "BLOCK") return block(encoded.reason);
		if (ledger && strings.some(s => ledger.match(s).length > 0)) return block("untrusted delegation provenance");
		return allow();
	} catch { return block("uninspectable delegation arguments"); }
}
