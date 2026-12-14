import type { LocalCommand } from "../types.ts";
import { homedir } from "node:os";
import { legacySvelkaStateHome, nakataStateHome } from "../../compat/nakata-storage.ts";
import { join } from "node:path";
import { readdirSync, readFileSync, statSync } from "node:fs";

const AGENTS_DIR = join(nakataStateHome(homedir()), "agents");
const LEGACY_AGENTS_DIR = join(legacySvelkaStateHome(homedir()), "agents");

function listAgentFiles(): string[] {
	const byName = new Map<string, string>();
	for (const dir of [LEGACY_AGENTS_DIR, AGENTS_DIR]) {
		try {
			for (const f of readdirSync(dir)) {
				if (!f.toLowerCase().endsWith(".md")) continue;
				const path = join(dir, f);
				try { if (statSync(path).isFile()) byName.set(f, path); } catch {}
			}
		} catch {}
	}
	return [...byName.values()].sort();
}

function firstLine(p: string): string {
	try {
		const first = readFileSync(p, "utf8").split("\n").find((l) => l.trim());
		return first ? first.replace(/^#+\s*/, "").trim() : "";
	} catch {
		return "";
	}
}

export const agentsCommand: LocalCommand = {
	type: "local",
	name: "agents",
	description: "List agent definitions stored in ~/.nakata/agents/ (legacy ~/.svelka/agents is also read).",
	async execute(input, _ctx) {
		const agents = listAgentFiles();
		const name = input.args[0];

		if (name) {
			// Show a specific agent: find by file stem or full name
			const match = agents.find(
				(p) =>
					p.endsWith(`/${name}.md`) ||
					p.endsWith(`/${name}`) ||
					p.endsWith(`\\${name}.md`) ||
					p.endsWith(`\\${name}`),
			);
			if (!match) {
				return {
					content: `Agent "${name}" not found in ${AGENTS_DIR}.`,
					isError: true,
				};
			}
			try {
				const body = readFileSync(match, "utf8");
				return { content: body };
			} catch {
				return { content: `Could not read ${match}.`, isError: true };
			}
		}

		if (agents.length === 0) {
			return {
				content: [
					`No agent definitions found in ${AGENTS_DIR}.`,
					"",
					"Create a Markdown file there to define a custom agent:",
					`  ${AGENTS_DIR}/<name>.md`,
					"",
					"Each file describes the agent role, capabilities, and default prompts.",
				].join("\n"),
			};
		}

		const lines = [`Agent definitions (${agents.length}):`];
		for (const p of agents) {
			const stem = p.split("/").pop()?.replace(/\.md$/, "") ?? p;
			const desc = firstLine(p);
			lines.push(desc ? `  ${stem.padEnd(20)} ${desc}` : `  ${stem}`);
		}
		lines.push("", `Run /agents <name> to show a specific agent definition.`);
		return { content: lines.join("\n") };
	},
};
