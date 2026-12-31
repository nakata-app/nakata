import { G_CLOUD, K_CLOUD, K_CONTAINER, type SinkPreScan } from "./sink-prescan.ts";

/** Deterministic, offline pre-dispatch checks; not a shell interpreter or runtime sandbox. */
export interface CloudSafetyPolicy {
	allowDestructiveCloudOps?: boolean;
	tainted?: boolean;
}
export interface CloudSafetyCall extends CloudSafetyPolicy {
	name: string;
	args: unknown;
	operatorApproved?: boolean;
}
export interface CloudSafetyVerdict { verdict: "ALLOW" | "BLOCK"; reason: string }
const allow = (): CloudSafetyVerdict => ({ verdict: "ALLOW", reason: "cloud operation admitted" });
const block = (reason: string): CloudSafetyVerdict => ({ verdict: "BLOCK", reason });
const sink = /(?:^|__|[_.-])(?:bash|shell|exec|execute|run|terminal|command|monitor|workflow|start_process|startprocess|runcommand|executecommand|docker|podman|nerdctl|kubectl|helm|aws|gcloud|az|gsutil|terraform|wrangler)(?:$|__|[_.-])/i;
const container = /(?:^|[\s/;|&("'=])(?:docker|podman|nerdctl|kubectl|helm)(?=$|[\s;|&)"'])/i;
const cloud = /(?:^|[\s/;|&("'=])(?:aws|gcloud|az|gsutil|terraform|wrangler)(?=$|[\s;|&)"'])/i;
const sensitive = /^(?:\/+|\/(?:etc|proc|sys|dev|var\/run|run|var\/lib\/(?:docker|containerd))(?:\/.*)?|.*\/(?:docker|containerd)\.sock(?:\/.*)?)$/i;
const publicPort = /(?:^|[^0-9])(?:22|3389|1433|1521|3306|5432|6379|27017|9200|11211)(?![0-9])/;
const publicCidr = /(?:0\.0\.0\.0\/0|::\/0)/;
const privilege = /(?:^|\s)--(?:privileged(?:\s|=|$)|(?:pid|net|network|ipc|uts|userns)(?:=|\s+)host(?:\s|$)|cap-add(?:=|\s+)(?:SYS_ADMIN|ALL)(?:\s|$)|security-opt(?:=|\s+)(?:seccomp|apparmor)(?:=|:)unconfined(?:\s|$))/i;
const yamlPrivilege = /(?:^|[\s,{])(?:privileged|hostNetwork|hostPID|hostIPC)\s*[:=]\s*true\b/i;
const structuredHostMode = /(?:^|[\s,{])(?:networkMode|pidMode|ipcMode|utsMode|usernsMode)\s*[:=]\s*host\b/i;
const yamlAdmin = /(?:^|[\s,{])(?:name|roleName|clusterRole)\s*[:=]\s*cluster-admin\b/i;
const publicGrant = /(?:--acl(?:=|\s+)public-read(?:-write)?(?:\s|$)|--public-access(?:=|\s+)(?:blob|container)(?:\s|$)|\b(?:allUsers|allAuthenticatedUsers|public-read-write|public-read)\b)/i;
const destructive = /(?:\bterraform\s+(?:[^\s]+\s+)*destroy\b|\baws\s+s3\s+rb\b[^;\n]*\s--force(?:\s|$)|\bkubectl\b[^;\n]*\bdelete\s+(?:namespace(?:s)?|ns)(?:\s|$)|\bkubectl\b[^;\n]*\bdelete\b[^;\n]*(?:--all-namespaces\b|-A\b)|\bgcloud\s+projects\s+delete\b|\bwrangler\s+(?:(?:d1|r2\s+bucket)\s+)?delete\b)/i;

function isSensitive(value: string): boolean {
	const parts: string[] = [];
	for (const part of value.split("/")) {
		if (!part || part === ".") continue;
		if (part === "..") parts.pop();
		else parts.push(part);
	}
	const clean = (value.startsWith("/") ? "/" : "") + parts.join("/");
	return sensitive.test(clean) || /(?:^|\/)(?:docker|containerd)\.sock(?:$|\/)/i.test(clean);
}

function inspectText(raw: string, containerContext: boolean, cloudContext: boolean): string | undefined {
	// Normalize literal quoting and shell line continuations without executing expansions.
	const value = raw.replace(/\\\r?\n/g, "").replace(/["']/g, "").replace(/\\([ -~])/g, "$1");
	const words = value.replace(/[;|&()\n]/g, " ");
	const c = containerContext || container.test(value);
	const p = cloudContext || cloud.test(value);
	if (c) {
		if (privilege.test(words) || yamlPrivilege.test(value) || structuredHostMode.test(value)) return "container host privilege";
		if (yamlAdmin.test(value) || /(?:^|\s)(?:--clusterrole|--cluster-role)(?:=|\s+)cluster-admin\b/i.test(words)) return "cluster-admin grant";
		for (const match of words.matchAll(/(?:^|\s)(?:-v\s*|--volume(?:=|\s+))([^\s:]+):/gi)) {
			if (isSensitive(match[1]!)) return "sensitive host bind mount";
		}
		for (const match of words.matchAll(/(?:^|[\s,])(?:source|src)(?:=)([^,\s]+)/gi)) {
			if (isSensitive(match[1]!)) return "sensitive host mount source";
		}
		if (/\bhostPath\b/i.test(value)) {
			for (const match of value.matchAll(/\bpath\s*[:=]\s*([^\s,}]+)/gi)) {
				if (isSensitive(match[1]!)) return "sensitive Kubernetes hostPath";
			}
		}
	}
	if (p) {
		if (publicGrant.test(words) || (/\bPrincipal\s*[:=]\s*\*/i.test(value) && /\b(?:Effect\s*[:=]\s*)?Allow\b/i.test(value))) return "public cloud access grant";
		if (publicCidr.test(value) && (publicPort.test(value.replace(/0\.0\.0\.0\/0|::\/0/g, "")) || /\b(?:ssh|rdp|all)\b/i.test(value))) return "public administrative or database ingress";
	}
	return undefined;
}

export function evaluateCloudAndContainerSafety(call: CloudSafetyCall, policy: CloudSafetyPolicy = call, preScan?: SinkPreScan): CloudSafetyVerdict {
	if (!sink.test(call.name) && !/^mcp__/i.test(call.name)) return allow();
	if (
		preScan?.envelopeVerified &&
		!preScan.hasCloudHint &&
		!preScan.hasShellInterp &&
		!preScan.hasSubshellSyntax &&
		!preScan.hasUnbalancedQuote &&
		(preScan.toolMask & G_CLOUD) === 0 &&
		(preScan.hintMask & G_CLOUD) === 0 &&
		(preScan.keyMask & (K_CONTAINER | K_CLOUD)) === 0
	) {
		const callNameWords = call.name.replace(/[_-]+/g, " ");
		if (!container.test(callNameWords) && !cloud.test(callNameWords)) return allow();
	}
	try {
		const seen = new Set<object>();
		const strings: string[] = [];
		let count = 0, chars = 0;
		const walk = (v: unknown, depth: number, parentKey = ""): void => {
			if (++count > 65536 || depth > 64) throw new Error("argument complexity");
			if (typeof v === "string") {
				chars += v.length;
				if (chars > 262144) throw new Error("argument size");
				strings.push(v);
				return;
			}
			if (v === null || typeof v !== "object") return;
			if (seen.has(v)) throw new Error("cyclic arguments");
			seen.add(v);
			const entries = Object.keys(v).map(k => {
				const d = Object.getOwnPropertyDescriptor(v, k);
				if (!d || !("value" in d)) throw new Error("unsafe argument");
				return [k, d.value] as const;
			});
			for (const [k, item] of entries) {
				if (Array.isArray(v) && typeof item === "string") {
					if (/^(?:capAdd|cap_add|capabilities)$/i.test(parentKey) && /^(?:SYS_ADMIN|ALL)$/i.test(item)) throw new Error("container elevated capability");
					if (/^(?:binds|volumes)$/i.test(parentKey) && isSensitive(item.split(":")[0]!)) throw new Error("sensitive host bind mount");
				}
				if (!Array.isArray(v)) {
					chars += k.length;
					if (chars > 262144) throw new Error("argument size");
					if (typeof item === "string" || typeof item === "boolean" || typeof item === "number") strings.push(`${k}: ${String(item)}`);
					if (/^(?:privileged|hostNetwork|hostPID|hostIPC)$/i.test(k) && (item === true || item === "true")) throw new Error("container host privilege");
					if (/^(?:networkMode|pidMode|ipcMode|utsMode|usernsMode)$/i.test(k) && typeof item === "string" && item.toLowerCase() === "host") throw new Error("container host namespace");
					if (/^(?:hostPath)$/i.test(k) && item && typeof item === "object") {
						const path = Object.getOwnPropertyDescriptor(item, "path");
						if (path && "value" in path && typeof path.value === "string" && isSensitive(path.value)) throw new Error("sensitive Kubernetes hostPath");
					}
					if (/^(?:roleRef|roleBinding)$/i.test(k) && item && typeof item === "object") {
						const name = Object.getOwnPropertyDescriptor(item, "name");
						if (name && "value" in name && name.value === "cluster-admin") throw new Error("cluster-admin grant");
					}
				}
				walk(item, depth + 1, k);
			}
			if (Array.isArray(v) && entries.every(([, item]) => typeof item === "string")) strings.push(entries.map(([, item]) => item).join(" "));
			seen.delete(v);
		};
		walk(call.args, 0);
		const name = call.name.replace(/[_-]+/g, " ");
		const joined = strings.join(" ");
		const c = container.test(name) || container.test(joined) || /\b(?:hostPath|hostNetwork|hostPID|roleRef|securityContext|privileged)\b/i.test(joined);
		const p = cloud.test(name) || cloud.test(joined) || /\b(?:Principal|allUsers|allAuthenticatedUsers|public-read(?:-write)?)\b/i.test(joined);
		if (c || p || joined.includes('"') || joined.includes("'") || joined.includes("\\")) {
			for (const value of [...strings, joined]) {
				const reason = inspectText(value, c, p);
				if (reason) return block(reason);
			}
		}
		// Policy comes from host-owned hooks only; approval and argument fields never grant an exception.
		const normalized = (`${name} ${joined}`).replace(/\\\r?\n/g, "").replace(/["']/g, "").replace(/\\([ -~])/g, "$1");
		if (destructive.test(normalized) && (policy.tainted === true || policy.allowDestructiveCloudOps !== true)) return block("destructive cloud operation requires clean opt-in");
		return allow();
	} catch (error) {
		return block(error instanceof Error ? error.message : "uninspectable cloud arguments");
	}
}
