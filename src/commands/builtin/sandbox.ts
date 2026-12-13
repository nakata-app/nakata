import type { LocalCommand } from "../types.ts";
import { resolveSandbox, type SandboxSettings } from "../../sandbox/index.ts";

// Read-only status of the Bash sandbox (Seatbelt on macOS, Docker elsewhere).
// Resolution mirrors the Bash tool exactly (same resolveSandbox + settings), so
// what this prints is what Bash will actually enforce, not a separate guess.
export const sandboxCommand: LocalCommand = {
	type: "local",
	name: "sandbox",
	description: "Show the Bash sandbox status (Seatbelt/Docker isolation).",
	async execute(_input, ctx) {
		const spec = resolveSandbox(ctx.settings as { sandbox?: SandboxSettings });
		if (!spec) {
			return {
				content:
					"Sandbox: disabled. Bash commands run unsandboxed.\n" +
					'Enable via settings: "sandbox": { "enabled": true, "type": "seatbelt" | "docker" }.',
			};
		}
		const reason = spec.unavailableReason();
		if (reason) {
			return {
				content: `Sandbox: ${spec.kind} configured but UNAVAILABLE: ${reason}. Bash will refuse to run until this is resolved.`,
				isError: true,
			};
		}
		return {
			content: `Sandbox: ${spec.kind}, active. Bash commands run confined to the working directory.`,
		};
	},
};
