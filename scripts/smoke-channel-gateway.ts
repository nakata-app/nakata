#!/usr/bin/env bun
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGatewayHandler } from "../src/gateway/channels.ts";
import { assertGatewayEnvironment, loadGatewayConfig } from "../src/gateway/config.ts";
import { GatewayCore } from "../src/gateway/core.ts";
import { ProcessGatewayRunner } from "../src/gateway/runner.ts";
import { GatewayStore } from "../src/gateway/store.ts";
import type { GatewayConfig, GatewayRunner } from "../src/gateway/types.ts";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

const root = join(tmpdir(), `svelka-channel-gateway-${process.pid}-${Date.now()}`);
mkdirSync(root, { recursive: true });

function fakeRunner(opts: { delay?: number; fail?: boolean } = {}): GatewayRunner & { calls: Array<{ profile: string; text: string; sessionId?: string }>; maxActive: number } {
	const calls: Array<{ profile: string; text: string; sessionId?: string }> = [];
	let active = 0;
	let maxActive = 0;
	return {
		calls,
		get maxActive() { return maxActive; },
		async run(profile, text, sessionId) {
			calls.push({ profile, text, sessionId });
			active++;
			maxActive = Math.max(maxActive, active);
			if (opts.delay) await Bun.sleep(opts.delay);
			active--;
			return opts.fail
				? { ok: false, result: "", sessionId: sessionId ?? "session-error", error: "failed after possible tools" }
				: { ok: true, result: `reply:${text}`, sessionId: sessionId ?? `session-${calls.length}` };
		},
	};
}

async function main(): Promise<void> {
	// Core: continuation, idempotency, persistence and per-conversation serialization.
	{
		const state = join(root, "core-state.json");
		const runner = fakeRunner();
		const core = new GatewayCore(new GatewayStore(state), runner);
		const base = { channel: "api" as const, conversationId: "private-chat-id", profile: "coder", text: "one" };
		const first = await core.handle({ ...base, requestId: "request-private-1" });
		const second = await core.handle({ ...base, text: "two", requestId: "request-private-2" });
		const duplicate = await core.handle({ ...base, requestId: "request-private-1" });
		const sameIdOtherConversation = await core.handle({ ...base, conversationId: "other-chat", requestId: "request-private-1" });
		check("first gateway message creates a session", first.sessionId === "session-1");
		check("next message resumes the same session", runner.calls[1]?.sessionId === "session-1" && second.sessionId === "session-1");
		check("duplicate request returns cached output", duplicate.cached && duplicate.result === first.result);
		check("same request id in another conversation cannot leak cached output", !sameIdOtherConversation.cached && runner.calls.length === 3);
		const raw = readFileSync(state, "utf8");
		check("state hashes raw conversation and request identifiers", !raw.includes("private-chat-id") && !raw.includes("request-private-1"));
		check("state file is owner-only", (statSync(state).mode & 0o777) === 0o600);
		const restartedRunner = fakeRunner();
		const restarted = new GatewayCore(new GatewayStore(state), restartedRunner);
		const cachedAfterRestart = await restarted.handle({ ...base, requestId: "request-private-1" });
		check("idempotency survives gateway restart", cachedAfterRestart.cached && restartedRunner.calls.length === 0);
	}
	// Cross-process commit safety: gateway/imessage/whatsapp daemons are separate
	// processes that share one state.json by default. Two independent GatewayStore
	// instances (simulating two daemons) must not clobber each other's commits.
	{
		const crossState = join(root, "cross-process-state.json");
		const storeA = new GatewayStore(crossState);
		const storeB = new GatewayStore(crossState);
		storeA.commit("30d36aa9aeae09e9c322f17c7d13842a1035dbe88abd25606d199f7279a902b7", "80d51bb829a6e379a6f43309aa6b28d206ff39953816b748267b16bed58be497", {
			ok: true, result: "from-a", sessionId: "session-a", profile: "coder", cached: false,
		});
		storeB.commit("ddb81244a13c6d38642c03c613793b9086475a6b3db2e89f710205112e540bae", "fbd41fd757b2b7fe504a036d4b62743ca38b10aa59ffb41d223b4dba39a935c0", {
			ok: true, result: "from-b", sessionId: "session-b", profile: "coder", cached: false,
		});
		const storeC = new GatewayStore(crossState);
		check("cross-process: earlier commit from A survives a later commit from B", storeC.getResult("80d51bb829a6e379a6f43309aa6b28d206ff39953816b748267b16bed58be497")?.result === "from-a");
		check("cross-process: later commit from B is also present", storeC.getResult("fbd41fd757b2b7fe504a036d4b62743ca38b10aa59ffb41d223b4dba39a935c0")?.result === "from-b");
		check("cross-process: A's session is visible after B's commit", storeC.getSession("30d36aa9aeae09e9c322f17c7d13842a1035dbe88abd25606d199f7279a902b7", "coder") === "session-a");
	}
	{
		const runner = fakeRunner({ delay: 20 });
		const core = new GatewayCore(new GatewayStore(join(root, "queue-state.json")), runner);
		const one = core.handle({ channel: "api", conversationId: "same", requestId: "q1", profile: "coder", text: "one" });
		const two = core.handle({ channel: "api", conversationId: "same", requestId: "q2", profile: "coder", text: "two" });
		await Promise.all([one, two]);
		check("same conversation runs serially", runner.maxActive === 1);
		check("queued message receives the session created ahead of it", runner.calls[1]?.sessionId === "session-1");
	}
	{
		const runner = fakeRunner({ fail: true });
		const core = new GatewayCore(new GatewayStore(join(root, "error-state.json")), runner);
		const msg = { channel: "api" as const, conversationId: "x", requestId: "error-id", profile: "coder", text: "danger" };
		await core.handle(msg);
		const retried = await core.handle(msg);
		check("failed request is cached instead of blindly replayed", retried.cached && runner.calls.length === 1);
	}

	// Config loader.
	const configPath = join(root, "gateway.json");
	writeFileSync(configPath, JSON.stringify({
		host: "127.0.0.1", port: 0, statePath: "state/relative.json",
		channels: { api: { tokenEnv: "API_TOKEN", profiles: ["coder", "researcher"], defaultProfile: "coder" } },
	}));
	const loaded = loadGatewayConfig(configPath);
	check("config loads API profile allowlist", loaded.api?.profiles.join(",") === "coder,researcher");
	check("config resolves relative state path beside config", loaded.statePath === join(root, "state", "relative.json"));
	check("gateway environment fails closed when an auth secret is absent", (() => { try { assertGatewayEnvironment(loaded, {}); return false; } catch { return true; } })());
	assertGatewayEnvironment(loaded, { API_TOKEN: "configured" });
	check("gateway environment accepts configured secrets", true);

	// HTTP/channel adapters.
	const config: GatewayConfig = {
		host: "127.0.0.1", port: 0, statePath: join(root, "adapter-state.json"), maxBodyBytes: 10_000, timeoutMs: 1000,
		api: { tokenEnv: "API_TOKEN", profiles: ["coder", "researcher"], defaultProfile: "coder" },
		telegram: { profile: "researcher", secretTokenEnv: "TG_SECRET", botTokenEnv: "TG_BOT", allowFrom: ["42"], allowPublic: false },
		slack: { profile: "coder", signingSecretEnv: "SLACK_SIGN", botTokenEnv: "SLACK_BOT" },
		discord: { profile: "coder", publicKeyEnv: "DISCORD_PUBLIC_KEY" },
		whatsapp: { profile: "coder", verifyTokenEnv: "WA_VERIFY", appSecretEnv: "WA_SECRET", accessTokenEnv: "WA_TOKEN", phoneNumberId: "phone-1" },
	};
	const discordKeys = generateKeyPairSync("ed25519");
	const discordPublicDer = discordKeys.publicKey.export({ type: "spki", format: "der" });
	const env = { API_TOKEN: "api-secret", TG_SECRET: "tg-secret", TG_BOT: "tg-bot", SLACK_SIGN: "slack-sign", SLACK_BOT: "slack-bot", DISCORD_PUBLIC_KEY: discordPublicDer.subarray(-32).toString("hex"), WA_VERIFY: "wa-verify", WA_SECRET: "wa-secret", WA_TOKEN: "wa-token" } as NodeJS.ProcessEnv;
	const runner = fakeRunner();
	const core = new GatewayCore(new GatewayStore(config.statePath), runner);
	const sent: Array<{ url: string; init?: RequestInit }> = [];
	const background: Promise<void>[] = [];
	const handler = createGatewayHandler(core, config, {
		env,
		fetcher: (async (input: string | URL | Request, init?: RequestInit) => {
			sent.push({ url: String(input), init });
			return new Response('{"ok":true}', { status: 200 });
		}) as typeof fetch,
		background: (task) => background.push(task),
		now: () => 1_700_000_000_000,
	});

	const apiBody = JSON.stringify({ conversation_id: "api-chat", request_id: "api-1", text: "hello" });
	check("API rejects missing bearer token", (await handler(new Request("http://x/v1/messages", { method: "POST", body: apiBody }))).status === 401);
	const apiRes = await handler(new Request("http://x/v1/messages", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer api-secret" }, body: apiBody }));
	const apiJson = await apiRes.json() as Record<string, unknown>;
	check("API dispatches to its default profile", apiRes.status === 200 && apiJson.profile === "coder");
	const forbidden = await handler(new Request("http://x/v1/messages", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer api-secret" }, body: JSON.stringify({ conversation_id: "x", request_id: "x", text: "x", profile: "security-auditor" }) }));
	check("API blocks profiles outside its allowlist", forbidden.status === 403);

	const tgBody = JSON.stringify({ update_id: 7, message: { text: "search", from: { id: 42 }, chat: { id: 42, type: "private" } } });
	check("Telegram rejects wrong webhook secret", (await handler(new Request("http://x/webhooks/telegram", { method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "wrong" }, body: tgBody }))).status === 401);
	const tgRes = await handler(new Request("http://x/webhooks/telegram", { method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "tg-secret" }, body: tgBody }));
	await Promise.all(background.splice(0));
	check("Telegram acknowledges before channel delivery", tgRes.status === 202);
	check("Telegram uses configured profile and sends reply", runner.calls.some((c) => c.profile === "researcher") && sent.some((s) => s.url.includes("api.telegram.org/bottg-bot/sendMessage")));

	const slackBody = JSON.stringify({ type: "event_callback", event_id: "Ev1", event: { type: "message", channel: "C1", ts: "100.1", text: "code" } });
	const slackTs = "1700000000";
	const slackSig = `v0=${createHmac("sha256", "slack-sign").update(`v0:${slackTs}:${slackBody}`).digest("hex")}`;
	const slackRes = await handler(new Request("http://x/webhooks/slack", { method: "POST", headers: { "content-type": "application/json", "x-slack-request-timestamp": slackTs, "x-slack-signature": slackSig }, body: slackBody }));
	await Promise.all(background.splice(0));
	check("Slack verifies signature and accepts event", slackRes.status === 202);
	check("Slack reply carries bearer credential", sent.some((s) => s.url === "https://slack.com/api/chat.postMessage" && new Headers(s.init?.headers).get("authorization") === "Bearer slack-bot"));
	const stale = await handler(new Request("http://x/webhooks/slack", { method: "POST", headers: { "content-type": "application/json", "x-slack-request-timestamp": "1", "x-slack-signature": "bad" }, body: slackBody }));
	check("Slack rejects stale/invalid signatures", stale.status === 401);

	const discordBody = JSON.stringify({ type: 2, id: "discord-1", application_id: "app-1", token: "interaction-token", channel_id: "channel-1", data: { name: "ask", options: [{ name: "prompt", value: "review this" }] } });
	const discordTs = "1700000000";
	const discordSig = sign(null, Buffer.from(discordTs + discordBody), discordKeys.privateKey).toString("hex");
	check("Discord rejects an invalid Ed25519 signature", (await handler(new Request("http://x/webhooks/discord", { method: "POST", headers: { "content-type": "application/json", "x-signature-ed25519": "bad", "x-signature-timestamp": discordTs }, body: discordBody }))).status === 401);
	const discordRes = await handler(new Request("http://x/webhooks/discord", { method: "POST", headers: { "content-type": "application/json", "x-signature-ed25519": discordSig, "x-signature-timestamp": discordTs }, body: discordBody }));
	await Promise.all(background.splice(0));
	check("Discord defers a valid interaction", discordRes.status === 200 && (await discordRes.json() as { type?: number }).type === 5);
	check("Discord sends the completed answer to the original interaction", sent.some((s) => s.url.includes("/webhooks/app-1/interaction-token/messages/@original") && s.init?.method === "PATCH"));

	const verify = await handler(new Request("http://x/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wa-verify&hub.challenge=abc"));
	check("WhatsApp verification returns challenge", verify.status === 200 && await verify.text() === "abc");
	const waBody = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ id: "wamid.1", from: "905", text: { body: "hello wa" } }] } }] }] });
	const waSig = `sha256=${createHmac("sha256", "wa-secret").update(waBody).digest("hex")}`;
	const waRes = await handler(new Request("http://x/webhooks/whatsapp", { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": waSig }, body: waBody }));
	await Promise.all(background.splice(0));
	check("WhatsApp verifies signature and accepts message", waRes.status === 202);
	check("WhatsApp sends through configured phone id", sent.some((s) => s.url.includes("/phone-1/messages")));

	// Real process runner boundary with a local fake entrypoint.
	const fakeEntry = join(root, "fake-svelka.ts");
	writeFileSync(fakeEntry, `const a=process.argv.slice(2); const r=a.indexOf('--resume'); console.log(JSON.stringify({is_error:false,result:a[a.indexOf('-p')+1],session_id:r>=0?a[r+1]:'new-session'}));`);
	chmodSync(fakeEntry, 0o700);
	const processRunner = new ProcessGatewayRunner(2000, process.execPath, fakeEntry);
	const processResult = await processRunner.run("coder", "literal $() `ticks`", "existing-session");
	check("process runner passes prompt as a literal argv value", processResult.result === "literal $() `ticks`");
	check("process runner forwards resume session", processResult.sessionId === "existing-session");

	console.error(`\nsmoke-channel-gateway: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().finally(() => rmSync(root, { recursive: true, force: true })).catch((err) => {
	console.error(err);
	process.exit(1);
});
