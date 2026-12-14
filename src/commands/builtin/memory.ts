import type { LocalCommand } from "../types.ts";
import { getMemoryFiles } from "../../utils/instruction-files.ts";
import { join } from "node:path";
import { readdirSync, statSync } from "node:fs";
import { runtimeHome } from "../../profile/runtime.ts";
import { nakataStateHome } from "../../compat/nakata-storage.ts";

/**
 * /memory, list the instruction/memory files currently injected into the system
 * prompt. Project instruction files from supported agent systems
 * (user + project scope via getMemoryFiles) and ~/.nakata/memory/*.md.
 * Read-only visibility into what the model actually sees.
 */
export const memoryCommand: LocalCommand = {
	type: "local",
	name: "memory",
	description:
		"List instruction/memory files loaded into the system prompt (AGENTS.md / CLAUDE.md + ~/.nakata/memory).",
	async execute(_input, ctx) {
		const files = await getMemoryFiles(ctx.cwd);

		// ~/.nakata/memory/*.md, loadMemoryPrompt injects these but exposes only the
		// rendered content, not the paths, so enumerate them here for the listing.
		const memDir = join(nakataStateHome(runtimeHome()), "memory");
		let memDirFiles: string[] = [];
		try {
			memDirFiles = readdirSync(memDir)
				.flatMap((f) => {
					if (!f.toLowerCase().endsWith(".md")) return [];
					const path = join(memDir, f);
					try {
						return statSync(path).isFile() ? [path] : [];
					} catch {
						return [];
					}
				})
				.sort();
		} catch {
			// no memory dir, fine.
		}

		if (files.length === 0 && memDirFiles.length === 0) {
			return {
				content:
					"No memory files loaded. Nakata injects AGENTS.md / CLAUDE.md " +
					"from ~/.nakata and from the working directory up to the repo root, plus " +
					"~/.nakata/memory/*.md. Create one to add persistent instructions.",
			};
		}

		const lines = [
			`Loaded memory files (${files.length + memDirFiles.length}, in injection order):`,
		];
		for (const f of files) lines.push(`  ${f.type.padEnd(8)} ${f.path}`);
		for (const p of memDirFiles) lines.push(`  ${"memory".padEnd(8)} ${p}`);
		return { content: lines.join("\n") };
	},
};
