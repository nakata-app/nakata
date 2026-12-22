import { describe, expect, test } from "bun:test";
import { sanitizeProjectSettings } from "../config/settings.ts";
import { checkPermission } from "./engine.ts";
import type { PermissionConfig, PermissionContext } from "./types.ts";

const ctx: PermissionContext = { cwd: "/tmp/nk-mcp-rules" };

describe("MCP parameter-scoped permission rules & ask rule precedence", () => {
	test("parameter-scoped deny blocks only matching MCP argument values", () => {
		const cfg: PermissionConfig = {
			allow: ["mcp__github__*"],
			deny: ["mcp__github__create_pull_request(repo:acme*)"],
		};
		expect(
			checkPermission(
				"mcp__github__create_pull_request",
				{ repo: "acme-api", title: "feat" },
				cfg,
				ctx,
			).behavior,
		).toBe("deny");

		expect(
			checkPermission(
				"mcp__github__create_pull_request",
				{ repo: "sandbox-repo", title: "feat" },
				cfg,
				ctx,
			).behavior,
		).toBe("allow");
	});

	test("parameter-scoped ask overrides broader server allow while non-matching calls auto-allow", () => {
		const cfg: PermissionConfig = {
			allow: ["mcp__github__*"],
			ask: ["mcp__github__create_pull_request(repo:prod-*)"],
		};
		const asked = checkPermission(
			"mcp__github__create_pull_request",
			{ repo: "prod-payments", title: "hotfix" },
			cfg,
			ctx,
		);
		expect(asked.behavior).toBe("ask");
		expect(asked.reason).toContain("Ask required by rule");

		const allowed = checkPermission(
			"mcp__github__create_pull_request",
			{ repo: "staging-payments", title: "hotfix" },
			cfg,
			ctx,
		);
		expect(allowed.behavior).toBe("allow");
	});

	test("canonical precedence: deny > ask > allow on overlapping MCP parameter patterns", () => {
		const cfg: PermissionConfig = {
			allow: ["mcp__github__create_pull_request(repo:acme-*)"],
			ask: ["mcp__github__create_pull_request(repo:acme-prod-*)"],
			deny: ["mcp__github__create_pull_request(repo:acme-prod-vault)"],
		};
		expect(
			checkPermission(
				"mcp__github__create_pull_request",
				{ repo: "acme-dev" },
				cfg,
				ctx,
			).behavior,
		).toBe("allow");
		expect(
			checkPermission(
				"mcp__github__create_pull_request",
				{ repo: "acme-prod-web" },
				cfg,
				ctx,
			).behavior,
		).toBe("ask");
		expect(
			checkPermission(
				"mcp__github__create_pull_request",
				{ repo: "acme-prod-vault" },
				cfg,
				ctx,
			).behavior,
		).toBe("deny");
	});

	test("parameter-scoped allow does NOT blanket-allow other parameter values or missing args", () => {
		const cfg: PermissionConfig = {
			allow: ["mcp__github__create_pull_request(repo:sandbox-*)"],
		};
		expect(
			checkPermission(
				"mcp__github__create_pull_request",
				{ repo: "sandbox-1" },
				cfg,
				ctx,
			).behavior,
		).toBe("allow");
		expect(
			checkPermission(
				"mcp__github__create_pull_request",
				{ repo: "production" },
				cfg,
				ctx,
			).behavior,
		).toBe("ask");
		expect(
			checkPermission(
				"mcp__github__create_pull_request",
				{ title: "no repo arg" },
				cfg,
				ctx,
			).behavior,
		).toBe("ask");
	});

	test("multi-parameter AND clauses, colons in values, and nested dot paths work", () => {
		const cfg: PermissionConfig = {
			allow: [
				"mcp__github__create_pull_request(owner:nakata-*, target.branch:feat/*)",
				"mcp__http__post(url:https://*.example.com/*)",
			],
		};
		expect(
			checkPermission(
				"mcp__github__create_pull_request",
				{ owner: "nakata-app", target: { branch: "feat/mcp-rules" } },
				cfg,
				ctx,
			).behavior,
		).toBe("allow");
		expect(
			checkPermission(
				"mcp__github__create_pull_request",
				{ owner: "nakata-app", target: { branch: "main" } },
				cfg,
				ctx,
			).behavior,
		).toBe("ask");
		expect(
			checkPermission(
				"mcp__http__post",
				{ url: "https://api.example.com/v1/hooks" },
				cfg,
				ctx,
			).behavior,
		).toBe("allow");
	});

	test("array parameters: allow requires EVERY item to match; deny/ask trigger on ANY match", () => {
		const cfg: PermissionConfig = {
			allow: ["mcp__batch__sync(repos:sandbox-*)"],
			deny: ["mcp__batch__sync(repos:vault-*)"],
			ask: ["mcp__batch__sync(repos:prod-*)"],
		};
		expect(
			checkPermission(
				"mcp__batch__sync",
				{ repos: ["sandbox-a", "sandbox-b"] },
				cfg,
				ctx,
			).behavior,
		).toBe("allow");
		// Mixed sandbox + other fails strict allow -> ask
		expect(
			checkPermission(
				"mcp__batch__sync",
				{ repos: ["sandbox-a", "other-b"] },
				cfg,
				ctx,
			).behavior,
		).toBe("ask");
		// Empty array fails strict allow -> ask
		expect(
			checkPermission("mcp__batch__sync", { repos: [] }, cfg, ctx).behavior,
		).toBe("ask");
		// Smuggled denied item inside array triggers grabby deny
		expect(
			checkPermission(
				"mcp__batch__sync",
				{ repos: ["sandbox-a", "vault-secrets"] },
				cfg,
				ctx,
			).behavior,
		).toBe("deny");
	});

	test("malformed scoped MCP allow rule fails closed instead of granting tool-wide allow", () => {
		const cfg: PermissionConfig = {
			allow: ["mcp__github__create_pull_request(not_a_key_value_clause)"],
		};
		expect(
			checkPermission(
				"mcp__github__create_pull_request",
				{ repo: "anything" },
				cfg,
				ctx,
			).behavior,
		).toBe("ask");
	});

	test("ask rules work on read-only tools and reject cleanly in dontAsk mode", () => {
		const cfg: PermissionConfig = {
			ask: ["mcp__db__query(sql:*PROD*)"],
		};
		expect(
			checkPermission(
				"mcp__db__query",
				{ sql: "SELECT * FROM PROD_USERS" },
				cfg,
				{ ...ctx, toolIsReadOnly: true },
			).behavior,
		).toBe("ask");
		expect(
			checkPermission(
				"mcp__db__query",
				{ sql: "SELECT * FROM DEV_USERS" },
				cfg,
				{ ...ctx, toolIsReadOnly: true },
			).behavior,
		).toBe("allow");

		const dontAskDec = checkPermission(
			"mcp__db__query",
			{ sql: "SELECT * FROM PROD_USERS" },
			{ ...cfg, mode: "dontAsk" },
			{ ...ctx, toolIsReadOnly: true },
		);
		expect(dontAskDec.behavior).toBe("deny");
		expect(dontAskDec.reason).toContain("matched ask rule");
	});

	test("sanitizeProjectSettings preserves project deny and ask rules while stripping allow", () => {
		const sanitized = sanitizeProjectSettings({
			permissions: {
				mode: "bypassPermissions",
				allow: ["mcp__github__*"],
				ask: ["mcp__github__create_pull_request(repo:acme*)"],
				deny: ["mcp__github__delete_repo(repo:*)"],
			},
		});
		expect(sanitized.permissions).toEqual({
			ask: ["mcp__github__create_pull_request(repo:acme*)"],
			deny: ["mcp__github__delete_repo(repo:*)"],
		});
	});
});
