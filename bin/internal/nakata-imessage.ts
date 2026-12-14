#!/usr/bin/env bun
// Personal iMessage daemon entrypoint. Polls the local Messages app's chat.db
// for allow-listed inbound messages and sends Nakata's replies via osascript.
// No Cloud API, no public webhook, no inbound port. macOS only.
import { loadGatewayConfig } from "../../src/gateway/config.ts";
import { GatewayCore } from "../../src/gateway/core.ts";
import { runIMessage } from "../../src/gateway/imessage.ts";
import { ProcessGatewayRunner } from "../../src/gateway/runner.ts";
import { GatewayStore } from "../../src/gateway/store.ts";

const config = loadGatewayConfig();
if (!config.imessage) {
	process.stderr.write(
		"nakata-imessage: no channels.imessage in gateway config\n",
	);
	process.exit(1);
}
const im = config.imessage;

const store = new GatewayStore(config.statePath);
const core = new GatewayCore(store, new ProcessGatewayRunner(config.timeoutMs));
const log = (message: string): void => {
	process.stderr.write(`${message}\n`);
};

let running = true;
process.once("SIGINT", () => {
	running = false;
	process.exit(0);
});
process.once("SIGTERM", () => {
	running = false;
	process.exit(0);
});

log(
	`imessage: starting for profile '${im.profile}' (${im.allowFrom.length} allowed senders)`,
);
void runIMessage(core, im, { log, pollMs: im.pollMs });

// Keep the process alive; signals above exit cleanly.
const heartbeat = setInterval(() => {
	if (!running) process.exit(0);
}, 1000);
void heartbeat;
