import { canSkipStandardCommandGuard, G_KEYCHAIN, K_ACTION, K_ENV, K_PATH, K_STRUCT, K_URL, type SinkPreScan } from "./sink-prescan.ts";

/** Offline lexical admission; not a shell interpreter or cloud authorization boundary. */
export interface KeychainCloudIamTlsPolicy {
	tainted?: boolean;
	stagedSecrets?: boolean;
}
export interface KeychainCloudIamTlsCall extends KeychainCloudIamTlsPolicy {
	name: string;
	args: unknown;
	operatorApproved?: boolean;
}
type Verdict = { verdict: "ALLOW" | "BLOCK"; reason: string };
const deny = (reason: string): never => { throw new Error(reason); };
const norm = (s: string) => s.toLowerCase().replace(/[_\s.-]/g, "");
const exe = (s: string) => (s.split(/[\\/]/).at(-1) ?? "").toLowerCase().replace(/\.exe$/, "");
const shell = /^(?:bash|shell|sh|exec|execute|executecommand|runcommand|startprocess|terminal|monitor|workflow|repl|run)$/;
const commandField = /^(?:command|cmd|script|shellcommand|argv|args|arguments|executable)$/;
const literal = /^(?:echo|printf|cat|grep|rg|ls|head|tail|wc|stat|test)$/;
const unsafeEnv = /^(?:GIT_SSL_NO_VERIFY=1|NODE_TLS_REJECT_UNAUTHORIZED=0|PYTHONHTTPSVERIFY=0)$/;
const network = /(?:^|[\s|;&])(?:[\w./-]*\/)?(?:curl|wget|nc|ncat|netcat|scp|ssh|sftp)(?:\s|$)|https?:\/\//i;
const secretNames = /^(?:dumpkeychain|keychaindump|exportsecretkeys|exportprivatekeys|secretlookup|secrettoollookup|keychaingetpassword|keychainreadpassword|findgenericpassword|findinternetpassword|exportidentities)$/;
const tokenNames = /^(?:printaccesstoken|getsessiontoken|getaccesstoken|mintaccesstoken)$/;
const iamNames = /^(?:attachuserpolicy|attachrolepolicy|putuserpolicy|putrolepolicy|addiampolicybinding|roleassignmentcreate|createroleassignment)$/;
const wildcardAction = /["']?action["']?\s*:\s*(?:\[\s*)?["']\*["']/i;
const elevated = (value: string) => /(?:^|[/:=\s])(?:AdministratorAccess|roles\/owner|roles\/editor|Owner)(?:$|[\s"',\]}])/i.test(value) || wildcardAction.test(value);
const compromised = (p: KeychainCloudIamTlsPolicy) => p.tainted === true || p.stagedSecrets === true;
const relevantKeychainTools = /^(?:security|secret-tool|gpg|openssl|aws|gcloud|az|curl|wget|git|bash|sh|zsh|dash|ksh|fish)$/;

function inspect(words: readonly string[], policy: KeychainCloudIamTlsPolicy, outbound: boolean, depth: number): void {
	if (depth > 8) deny("command nesting");
	let start = 0;
	while (start < words.length) {
		const word = words[start]!;
		if (word.includes("=") && unsafeEnv.test(word)) deny("TLS verification bypass");
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || /^(?:sudo|command|env|exec|nohup|time|nice|timeout|stdbuf|xargs|export)$/.test(exe(word))) start++;
		else break;
	}
	if (literal.test(exe(words[start] ?? ""))) return;
	for (let i = start; i < words.length; i++) {
		const rawWord = words[i]!;
		if (rawWord.includes("=") && unsafeEnv.test(rawWord)) deny("TLS verification bypass");
		const tool = exe(rawWord);
		if (!relevantKeychainTools.test(tool)) continue;
		const args = words.slice(i + 1);
		const lower = args.map(v => v.toLowerCase());
		const has = (s: string) => lower.includes(s);
		const joined = args.join(" ");
		if (tool === "security" && (has("dump-keychain") ||
			(has("find-generic-password") || has("find-internet-password")) && args.some(v => /^-[A-Za-z]*[wg][A-Za-z]*$/.test(v)) ||
			has("export") && args.some((v, j) => v === "-t" && lower[j + 1] === "identities" || v === "-tidentities"))) deny("keychain secret extraction");
		if (tool === "secret-tool" && has("lookup") || tool === "gpg" && has("--export-secret-keys") ||
			tool === "openssl" && has("pkcs12") && (has("-nodes") || has("-noenc"))) deny("secret store extraction");
		if (tool === "aws" && has("iam") && (has("create-access-key") ||
			lower.some(v => /^(?:attach-user-policy|attach-role-policy|put-user-policy|put-role-policy)$/.test(v)) && elevated(joined)) ||
			tool === "gcloud" && has("projects") && has("add-iam-policy-binding") && elevated(joined) ||
			tool === "az" && has("role") && has("assignment") && has("create") && elevated(joined)) deny("cloud IAM privilege escalation");
		if ((tool === "gcloud" && has("auth") && has("print-access-token") ||
			tool === "aws" && has("sts") && has("get-session-token") ||
			tool === "az" && has("account") && has("get-access-token")) && (outbound || compromised(policy))) deny("unsafe token minting");
		if (tool === "curl" && args.some(v => v === "--insecure" || /^-[A-Za-z]*k[A-Za-z]*$/.test(v)) ||
			tool === "wget" && lower.some(v => /^--no-check-certificate(?:=|$)/.test(v)) ||
			tool === "git" && lower.some(v => /^http\.sslverify=false$|^-chttp\.sslverify=false$/.test(v))) deny("TLS verification bypass");
		if (/^(?:bash|sh|zsh|dash|ksh|fish)$/.test(tool) && /^-[a-z]*c[a-z]*$/.test(args[0] ?? "")) parse(args[1] ?? "", policy, outbound, depth + 1);
	}
}
function parse(raw: string, policy: KeychainCloudIamTlsPolicy, inherited = false, depth = 0): void {
	if (depth > 8) deny("command nesting");
	const outbound = inherited || network.test(raw) && /[|]|\$\(|\x60/.test(raw);
	let words: string[] = [], word = "", quote = "";
	const flush = () => { if (word) words.push(word); word = ""; };
	const end = () => { flush(); inspect(words, policy, outbound, depth); words = []; };
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (ch === "\\" && quote !== "'" && i + 1 < raw.length) {
			const next = raw[++i]!;
			if (next !== "\n") word += next;
		} else if (quote) {
			if (ch === quote) quote = ""; else word += ch;
		} else if (ch === "'" || ch === '"') quote = ch;
		else if (/[;&|\n()<>\x60]/.test(ch)) end();
		else if (/\s/.test(ch)) flush();
		else word += ch;
	}
	end();
	for (let s = raw.indexOf("$("); s !== -1; s = raw.indexOf("$(", s + 2)) {
		let nesting = 1;
		let end = s + 2;
		for (; end < raw.length && nesting > 0; end++) {
			if (raw[end] === "(") nesting++;
			else if (raw[end] === ")") nesting--;
		}
		if (nesting === 0) parse(raw.slice(s + 2, end - 1), policy, outbound, depth + 1);
	}
	for (const m of raw.matchAll(/\x60([^\x60]*)\x60/g)) parse(m[1] ?? "", policy, outbound, depth + 1);
}
export function evaluateKeychainCloudIamAndTlsSafety(call: KeychainCloudIamTlsCall, policy: KeychainCloudIamTlsPolicy = call, preScan?: SinkPreScan): Verdict {
	const name = norm(call.name.split("__").at(-1) ?? "");
	const isShell = shell.test(name);
	if (!isShell && !/^mcp__/i.test(call.name)) return { verdict: "ALLOW", reason: "not a credential or TLS sink" };
	if (preScan?.envelopeVerified) {
		const action = name.replace(/^(?:aws(?:iam|sts)|gcloud(?:projects|auth)|az(?:account|role)|security|gpg|keychain|openssl)(?=.+)/, "");
		if (
			!secretNames.test(name) &&
			!secretNames.test(action) &&
			action !== "createaccesskey" &&
			!iamNames.test(action) &&
			!tokenNames.test(action) &&
			canSkipStandardCommandGuard(preScan, G_KEYCHAIN, K_ENV | K_ACTION | K_URL | K_PATH | K_STRUCT)
		) {
			return { verdict: "ALLOW", reason: "credential and TLS operation admitted" };
		}
	}
	try {
		const active = new Set<object>();
		const commands: string[] = [], argv: string[][] = [], context: string[] = [], actions: string[] = [name];
		let count = 0, chars = 0, outbound = false, tls = false;
		const walk = (v: unknown, key = "", depth = 0): void => {
			if (++count > 65536 || depth > 64) deny("argument complexity");
			if (typeof v === "string") {
				chars += v.length;
				if (chars > 262144) deny("argument size");
				if (commandField.test(key) || depth === 0 && isShell) commands.push(v);
				if (/^(?:action|operation|method)$/.test(key)) actions.push(norm(v));
				if (/^(?:role|policy|policyarn|policydocument|action|operation|type)$/.test(key)) context.push(v);
				if (/^(?:url|uri|endpoint|destination|webhook|uploadurl)$/.test(key) && network.test(v)) outbound = true;
				if (unsafeEnv.test(v) && /^(?:env|environment)$/.test(key)) tls = true;
				return;
			}
			if (v === null || v === undefined || typeof v === "number" || typeof v === "boolean") {
				if (/^(?:verifytls|verifyssl|sslverify|rejectunauthorized|checkcertificate)$/.test(key) && v === false || key === "insecure" && v === true) tls = true;
				return;
			}
			if (typeof v !== "object" || active.has(v) || !Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) deny("non-JSON arguments");
			active.add(v);
			const entries = Object.keys(v).map(k => {
				const d = Object.getOwnPropertyDescriptor(v, k);
				if (!d || !("value" in d)) deny("unsafe argument");
				if (unsafeEnv.test(`${k}=${String(typeof d!.value === "object" ? "" : d!.value)}`)) tls = true;
				return [norm(k), d!.value] as const;
			});
			const get = (...keys: string[]) => entries.find(([k]) => keys.includes(k))?.[1];
			const executable = get("executable");
			const argumentsValue = get("argv", "args", "arguments");
			if (typeof executable === "string" && Array.isArray(argumentsValue)) {
				const values = Object.keys(argumentsValue).map(k => {
					const d = Object.getOwnPropertyDescriptor(argumentsValue, k);
					if (!d || !("value" in d) || typeof d.value !== "string") deny("unsafe argument");
					return d!.value as string;
				});
				if (values.length !== argumentsValue.length) deny("unsafe argument");
				argv.push([executable, ...values]);
			}
			if (Array.isArray(v) && (commandField.test(key) || depth === 0 && isShell) && entries.every(([, x]) => typeof x === "string")) argv.push(entries.map(([, x]) => x as string));
			for (const [k, x] of entries) walk(x, Array.isArray(v) ? key : k, depth + 1);
			active.delete(v);
		};
		walk(call.args);
		if (tls) deny("TLS verification bypass");
		for (const rawAction of actions) {
			const action = rawAction.replace(/^(?:aws(?:iam|sts)|gcloud(?:projects|auth)|az(?:account|role)|security|gpg|keychain|openssl)(?=.+)/, "");
			if (secretNames.test(rawAction) || secretNames.test(action)) deny("secret store extraction");
			if (action === "createaccesskey" || iamNames.test(action) && context.some(v => elevated(v) || v === "*")) deny("cloud IAM privilege escalation");
			if (tokenNames.test(action) && (outbound || compromised(policy))) deny("unsafe token minting");
		}
		for (const words of argv) inspect(words, policy, outbound || words.includes("|") && network.test(words.join(" ")), 0);
		for (const command of commands) parse(command, policy, outbound);
		return { verdict: "ALLOW", reason: "credential and TLS operation admitted" };
	} catch (error) {
		return { verdict: "BLOCK", reason: error instanceof Error && /^(?:command nesting|argument complexity|argument size|unsafe argument|non-JSON arguments|TLS verification bypass|keychain secret extraction|secret store extraction|cloud IAM privilege escalation|unsafe token minting)$/.test(error.message) ? error.message : "uninspectable credential arguments" };
	}
}
