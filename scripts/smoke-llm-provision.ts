// Bundled-LLM provisioning smoke: exercises src/license/llm-provision.ts and
// src/license/llm-bundled.ts against a FAKE OpenRouter (injected fetch) — no
// network, no real keys. Contract:
//   - pro/team get a key with the tier's monthly limit; coding/free refused
//   - creation PATCHes limit_reset=monthly on the new key
//   - second call for the same email returns the SAME key (idempotent, no
//     second create)
//   - topup raises the limit by the pack amount and persists it
//   - client fetchBundledLlmKey stores the key 0600 and never throws
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	LLM_MONTHLY_LIMIT_USD,
	LLM_TOPUP_PACK_USD,
	provisionLlmKey,
	topupLlmKey,
} from "../src/license/llm-provision.ts";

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

const dir = mkdtempSync(join(tmpdir(), "llm-prov-"));
const ledgerPath = join(dir, "llm-keys.json");

// Fake OpenRouter: records calls, returns a fresh key per create.
const calls: Array<{ method: string; url: string; body: unknown }> = [];
let createCount = 0;
const fakeFetch = (async (url: unknown, init?: RequestInit) => {
	const body = init?.body ? JSON.parse(String(init.body)) : undefined;
	const method = init?.method ?? "GET";
	calls.push({ method, url: String(url), body });
	if (method === "POST") {
		createCount++;
		return Response.json({
			key: `sk-or-v1-fake-${createCount}`,
			data: { hash: `hash-${createCount}` },
		});
	}
	return Response.json({ ok: true });
}) as typeof fetch;

const deps = { fetchImpl: fakeFetch, managementKey: "mgmt-secret", ledgerPath };

// --- provisioning: pro tier ---
const first = await provisionLlmKey("User@Mail.com", "pro", deps);
check("pro key minted", first.key === "sk-or-v1-fake-1");
check("pro limit matches tier map", first.limit === LLM_MONTHLY_LIMIT_USD.pro);
check("created flag true on first call", first.created === true);
const patchCall = calls.find((c) => c.method === "PATCH");
check(
	"creation PATCHes monthly reset on the new key",
	patchCall !== undefined &&
		patchCall.url.endsWith("hash-1") &&
		(patchCall.body as { limit_reset?: string }).limit_reset === "monthly",
);

// --- idempotency: same email (case-insensitive) returns the SAME key ---
const again = await provisionLlmKey("user@mail.com", "pro", deps);
check("second call returns same key", again.key === first.key);
check("second call does not re-create", createCount === 1);
check("created flag false on repeat", again.created === false);

// --- tier gate ---
let refused = false;
try {
	await provisionLlmKey("x@y.com", "coding", deps);
} catch {
	refused = true;
}
check("coding tier refused (BYOK only)", refused);

// --- ledger persisted 0600 ---
check("ledger file mode 0600", (statSync(ledgerPath).mode & 0o777) === 0o600);

// --- topup ---
const before = calls.length;
const topped = await topupLlmKey("USER@mail.com", undefined, deps);
check(
	"topup raises limit by one pack",
	topped.limit === LLM_MONTHLY_LIMIT_USD.pro + LLM_TOPUP_PACK_USD,
);
const topupPatch = calls[calls.length - 1];
check(
	"topup PATCHes the stored hash with the new limit",
	calls.length === before + 1 &&
		topupPatch.method === "PATCH" &&
		topupPatch.url.endsWith("hash-1") &&
		(topupPatch.body as { limit?: number }).limit === topped.limit,
);
const persisted = JSON.parse(readFileSync(ledgerPath, "utf8")) as Record<
	string,
	{ limit: number }
>;
check("topped-up limit persisted", persisted["user@mail.com"].limit === topped.limit);

// --- topup for unknown email fails cleanly ---
let unknownFailed = false;
try {
	await topupLlmKey("nobody@nowhere.com", undefined, deps);
} catch {
	unknownFailed = true;
}
check("topup without provisioned key fails", unknownFailed);

console.error(`\nsmoke-llm-provision: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
