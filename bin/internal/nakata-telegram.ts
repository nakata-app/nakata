#!/usr/bin/env bun
// Telegram daemon entrypoint. Long-polls getUpdates, so no public webhook,
// no tunnel and no inbound port: the machine reaches out to Telegram, exactly
// like the personal WhatsApp daemon does.
//
//   export NAKATA_TELEGRAM_BOT_TOKEN="123456:AA..."   # from @BotFather
//   export NAKATA_TELEGRAM_PROFILE="hukuk"            # optional, default "hukuk"
//   export NAKATA_TELEGRAM_ALLOW="12345678"           # comma-separated chat/user ids
//   # For an intentionally public bot only:
//   export NAKATA_TELEGRAM_PUBLIC=1
//   bun run bin/nakata-telegram.ts
import { join } from "node:path";
import { nakataEnv } from "../../src/compat/nakata-env.ts";
import { nakataStateHome } from "../../src/compat/nakata-storage.ts";
import { GatewayCore } from "../../src/gateway/core.ts";
import { ProcessGatewayRunner } from "../../src/gateway/runner.ts";
import { GatewayStore } from "../../src/gateway/store.ts";
import { runTelegramPoll } from "../../src/gateway/telegram-poll.ts";
import { resolveProfile, runtimeHome } from "../../src/profile/runtime.ts";

const token = nakataEnv("TELEGRAM_BOT_TOKEN")?.trim();
if (!token) {
	process.stderr.write(
		"NAKATA_TELEGRAM_BOT_TOKEN required (get one from @BotFather on Telegram)\n",
	);
	process.exit(1);
}

const profile = nakataEnv("TELEGRAM_PROFILE")?.trim() || "hukuk";
const allowFrom = (nakataEnv("TELEGRAM_ALLOW") ?? "")
	.split(",")
	.map((s) => s.trim())
	.filter(Boolean);
const allowPublic = nakataEnv("TELEGRAM_PUBLIC") === "1";
if (allowFrom.length === 0 && !allowPublic) {
	process.stderr.write(
		"NAKATA_TELEGRAM_ALLOW must contain at least one chat/user id. " +
			"Set NAKATA_TELEGRAM_PUBLIC=1 only for an intentionally public bot.\n",
	);
	process.exit(1);
}

const timeoutMs = Number(nakataEnv("TELEGRAM_TIMEOUT_MS") ?? 420_000);
if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000) {
	process.stderr.write("NAKATA_TELEGRAM_TIMEOUT_MS must be an integer >= 1000\n");
	process.exit(1);
}
const stateDir = join(nakataStateHome(runtimeHome()), "telegram");

// Fail fast on a missing profile rather than after the first message arrives.
resolveProfile(profile);

const core = new GatewayCore(
	new GatewayStore(join(stateDir, "gateway-state.json")),
	new ProcessGatewayRunner(timeoutMs),
);

const ac = new AbortController();
for (const sig of ["SIGINT", "SIGTERM"] as const) {
	process.on(sig, () => {
		process.stderr.write("\n[telegram] shutting down\n");
		ac.abort();
	});
}

if (allowPublic) {
	process.stderr.write(
		"[telegram] PUBLIC MODE enabled explicitly; any Telegram user can invoke the agent\n",
	);
}

await runTelegramPoll(
	core,
	{
		token,
		profile,
		allowFrom,
		allowPublic,
		statePath: join(stateDir, "offset.json"),
	},
	{ signal: ac.signal, log: (m) => process.stderr.write(`${m}\n`) },
);
