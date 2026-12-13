import { assertGatewayBinding, assertGatewayEnvironment, loadGatewayConfig } from "./config.ts";
import { GatewayCore } from "./core.ts";
import { GatewayStore } from "./store.ts";
import { ProcessGatewayRunner } from "./runner.ts";
import { createGatewayHandler } from "./channels.ts";
import { resolveProfile } from "../profile/runtime.ts";

export function startGateway(): ReturnType<typeof Bun.serve> {
	const config = loadGatewayConfig();
	assertGatewayEnvironment(config);
	assertGatewayBinding(config);
	const profiles = new Set([
		...(config.api?.profiles ?? []),
		...(config.telegram ? [config.telegram.profile] : []),
		...(config.slack ? [config.slack.profile] : []),
		...(config.discord ? [config.discord.profile] : []),
		...(config.whatsapp ? [config.whatsapp.profile] : []),
	]);
	for (const profile of profiles) resolveProfile(profile);
	const store = new GatewayStore(config.statePath);
	const core = new GatewayCore(store, new ProcessGatewayRunner(config.timeoutMs));
	const fetchHandler = createGatewayHandler(core, config, {
		log: (message) => process.stderr.write(`${message}\n`),
	});
	const server = Bun.serve({ hostname: config.host, port: config.port, maxRequestBodySize: config.maxBodyBytes, fetch: fetchHandler });
	process.stderr.write(`[gateway] listening on http://${config.host}:${server.port}\n`);
	return server;
}
