import { accessSync, constants } from "node:fs";
import type { LocalCommand } from "../types.ts";

async function checkProvider(model: string): Promise<string> {
	const [{ resolveProviderConfig }, { assertEnterpriseProviderAllowed }] = await Promise.all([
		import("../../provider/index.ts"),
		import("../../security/enterprise-policy.ts"),
	]);
	const config = resolveProviderConfig(model);
	const base =
		config.baseUrl ??
		(config.type === "openai" ? "https://api.openai.com/v1" : undefined);
	if (!base) return "FAIL, provider base URL is not configured";
	try { assertEnterpriseProviderAllowed(config.type, base); }
	catch (error) { return "FAIL, " + (error instanceof Error ? error.message : "enterprise policy blocked provider check"); }
	if (!config.apiKey) return "FAIL, provider credential is missing";

	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 8_000);
	try {
		const url = `${base.replace(/\/$/, "")}/models`;
		const headers: Record<string, string> =
			config.type === "anthropic" || config.type === "minimax"
				? {
						"x-api-key": config.apiKey,
						"anthropic-version": "2023-06-01",
					}
				: { authorization: `Bearer ${config.apiKey}` };
		const response = await fetch(url, { headers, signal: controller.signal });
		return response.ok
			? `ok, HTTP ${response.status} ${url}`
			: `FAIL, HTTP ${response.status} ${url}`;
	} catch (error) {
		return `FAIL, ${error instanceof Error ? error.message : String(error)}`;
	} finally {
		clearTimeout(timeout);
	}
}

function providerKeyVar(type: string): string {
	switch (type) {
		case "deepseek":
			return "DEEPSEEK_API_KEY";
		case "minimax":
			return "MINIMAX_API_KEY";
		case "anthropic":
			return "ANTHROPIC_API_KEY";
		case "glm":
			return "ZAI_API_KEY";
		default:
			return "OPENAI_API_KEY";
	}
}

function wireLabel(type: string): string {
	if (type === "anthropic" || type === "minimax") return "anthropic-wire";
	return "openai-wire";
}

export const doctorCommand: LocalCommand = {
	type: "local",
	name: "doctor",
	description: "Diagnose the Nakata setup (provider, auth, tools, runtime).",
	async execute(input, ctx) {
		const [
			{ detectProviderType, modelCatalog, resolveProviderConfig },
			{ isOAuthConfigured },
			{ readStoredAccessToken },
			{ loadSettingsLayers, resolvePlatformPaths },
			{ McpManager },
			{ getMcpSecurityStatus },
			{
				enterprisePolicyStatus,
				enterpriseIdentityGateStatus,
				enterprisePostureGateStatus,
				setEnterprisePostureGate,
			},
			{
				checkEnterpriseIntegrations,
				enterpriseIntegrationsRequired,
				integrationConfigStatus,
			},
			{ enterpriseSsoStatus },
			{ readEnterpriseSecurityPreference },
		] = await Promise.all([
			import("../../provider/index.ts"),
			import("../../auth/oauth.ts"),
			import("../../auth/store.ts"),
			import("../../config/settings.ts"),
			import("../../mcp/manager.ts"),
			import("../../mcp/security-proxy.ts"),
			import("../../security/enterprise-policy.ts"),
			import("../../security/enterprise-integrations.ts"),
			import("../../security/enterprise-oidc.ts"),
			import("../../security/enterprise-activation.ts"),
		]);
		const type = detectProviderType(ctx.model);
		const gateway = process.env.SVELKA_GATEWAY_BASE_URL;
		const keyVar = providerKeyVar(type);
		// Presence only -- never print the secret itself.
		const hasProviderKey = !!(process.env.SVELKA_PROVIDER_KEY || process.env[keyVar]);
		const hasToken = !!readStoredAccessToken();
		const mode =
			(ctx.settings.permissions as { mode?: string } | undefined)?.mode ??
			"default";
		const runtime = process.versions.bun
			? `bun ${process.versions.bun}`
			: `node ${process.version}`;

		const lines = [
			"Nakata doctor",
			`  runtime:       ${runtime}`,
			`  model:         ${ctx.model} (${type})`,
			`  tools:         ${ctx.toolNames.length}`,
			`  commands:      ${ctx.commands.length}`,
			`  permission:    ${mode}`,
		];

		let ready: boolean;
		if (gateway) {
			lines.push(`  gateway:       ${gateway}`);
			lines.push(
				`  oauth config:  ${isOAuthConfigured() ? "configured" : "STUB -- set SVELKA_OAUTH_* (nakata.app)"}`,
			);
			lines.push(`  auth token:    ${hasToken ? "present" : "MISSING -- run /login"}`);
			ready = hasToken;
		} else {
			lines.push(`  gateway:       off (direct ${type})`);
			lines.push(`  provider key:  ${keyVar} ${hasProviderKey ? "ok" : "MISSING"}`);
			ready = hasProviderKey;
		}
		const layers = loadSettingsLayers(ctx.cwd);
		const settingsErrors = layers.flatMap((layer) => layer.errors);
		lines.push(
			`  settings:      ${settingsErrors.length === 0 ? "valid" : `INVALID (${settingsErrors.length} error(s))`}`,
		);
		const blueTeam = getMcpSecurityStatus();
		lines.push("", "Blue Team");
		lines.push("  MCP mode:      " + blueTeam.mode);
		lines.push("  Pipelock:      " + (blueTeam.pipelockReady ? "ready" : "MISSING — MCP stdio fails closed"));
		lines.push("  policy:        " + (blueTeam.policyReady ? "ready" : "MISSING"));
		lines.push("  evidence:      " + (blueTeam.evidenceDirState === "private" ? "private (0700)" : blueTeam.evidenceDirState === "missing" ? "created securely on first protected MCP start" : "UNSAFE permissions or symlink"));
		lines.push("  network:       Nakata process proxy is app-level; OS-wide egress must be enforced outside Nakata");
		const enterprise = enterprisePolicyStatus();
		const activation = readEnterpriseSecurityPreference();
		const activationLabel = process.env.NAKATA_ENTERPRISE_SECURITY_REQUIRED === "1"
			? "MDM enforced"
			: activation.error
				? "UNSAFE STATE · add-on loaded fail-closed"
				: activation.configured
					? activation.enabled ? "enabled · saved across profiles/restarts" : "disabled · explicit saved choice"
					: "default off · no saved choice";
		lines.push("  Enterprise Security: " + (enterprise.enabled ? (enterprise.ready ? "enabled · policy verified (SHA-256 pinned)" : "enabled · NOT READY — " + (enterprise.reason ?? "policy invalid")) : "disabled · standard Nakata mode"));
		lines.push("  Enterprise choice:  " + activationLabel);
		const identityGate = enterpriseIdentityGateStatus();
		const postureGate = enterprisePostureGateStatus();
		const integrationsConfig = integrationConfigStatus();
		lines.push("  Enterprise SSO: " + (!enterprise.enabled ? "not checked · plug-in disabled" : identityGate.required ? (identityGate.authenticated ? "authenticated" : "BLOCKED — " + identityGate.reason) : "optional / not enforced"));
		lines.push("  Device posture: " + (!enterprise.enabled ? "not checked · plug-in disabled" : postureGate.required ? (postureGate.ready ? "verified · " + (postureGate.validUntil ?? "fresh") : "BLOCKED — " + postureGate.reason) : "not enforced"));
		lines.push("  Integration config: " + (!enterprise.enabled ? "not checked · plug-in disabled" : integrationsConfig.configured ? "verified file configured" : integrationsConfig.required ? "NOT READY — " + (integrationsConfig.reason ?? "required") : "not configured"));
		if (enterprise.enabled && !enterprise.ready) ready = false;
		if (enterprise.enabled && identityGate.required && !identityGate.authenticated) ready = false;
		if (enterprise.enabled && postureGate.required && !postureGate.ready) ready = false;
		if (enterprise.enabled && integrationsConfig.required && !integrationsConfig.configured) ready = false;
		try {
			accessSync(ctx.cwd, constants.R_OK | constants.W_OK);
			lines.push("  workspace:     readable + writable");
		} catch {
			lines.push("  workspace:     NOT readable/writable");
			ready = false;
		}
		const projectSettings = resolvePlatformPaths(ctx.cwd).projectSettingsPath;
		lines.push(`  project config:${projectSettings}`);

		if (input.args.includes("--live")) {
			lines.push("", "Live checks");
			if (enterprise.enabled) {
				const sso = await enterpriseSsoStatus();
				lines.push("  Company SSO:   " + (sso.authenticated ? "verified" + (sso.email ? " · " + sso.email : "") : sso.required ? "BLOCKED — " + (sso.reason ?? "login required") : "optional / not enforced"));
				const integrationStatus = await checkEnterpriseIntegrations({ userName: sso.email });
				const postureRequired = enterpriseIntegrationsRequired() || !integrationStatus.ready || integrationStatus.checks.some(check => check.required);
				setEnterprisePostureGate(postureRequired, integrationStatus.ready, integrationStatus.reason);
				lines.push("  Integrations:  " + (integrationStatus.ready ? "ready" : "NOT READY — " + (integrationStatus.reason ?? "required check failed")));
				for (const check of integrationStatus.checks) {
					lines.push("    " + check.id + ": " + (check.ok ? "ok" : "FAIL") + (check.detail ? " · " + check.detail : ""));
				}
				if (sso.required && !sso.authenticated) ready = false;
				if (postureRequired && !integrationStatus.ready) ready = false;
			} else {
				lines.push("  Enterprise integrations: skipped · optional plug-in disabled");
			}
			const providerResult = await checkProvider(ctx.model);
			lines.push(`  provider:      ${providerResult}`);
			if (providerResult.startsWith("FAIL")) ready = false;

			const mcpLogs: string[] = [];
			const manager = new McpManager(ctx.cwd);
			try {
				await manager.start((line) => mcpLogs.push(line));
				lines.push(
					`  MCP:           ${manager.serverNames().length} connected`,
					...mcpLogs.map((line) => `                 ${line}`),
				);
			} finally {
				manager.shutdown();
			}
		} else {
			lines.push("  live checks:   skipped, run /doctor --live");
		}

		// Providers section: one row per unique provider type in the catalog.
		lines.push("");
		lines.push("Providers");
		const catalog = modelCatalog();
		const seen = new Set<string>();
		for (const model of catalog) {
			const pType = detectProviderType(model);
			if (seen.has(pType)) continue;
			seen.add(pType);
			const cfg = resolveProviderConfig(model);
			const pKeyVar = providerKeyVar(pType);
			const keyPresent = !!(process.env.SVELKA_PROVIDER_KEY || process.env[pKeyVar]);
			const keyStatus = keyPresent
				? `set (${pKeyVar})`
				: `MISSING (${pKeyVar})`;
			const wire = wireLabel(pType);
			lines.push(`  ${pType}`);
			lines.push(`    model:    ${model}`);
			lines.push(`    key:      ${keyStatus}`);
			lines.push(`    baseUrl:  ${cfg.baseUrl ?? "(default)"}`);
			lines.push(`    wire:     ${wire}`);
		}

		if (settingsErrors.length > 0) ready = false;
		lines.push("", `Status: ${ready ? "READY" : "NOT READY (see above)"}`);
		return { content: lines.join("\n"), isError: !ready };
	},
};
