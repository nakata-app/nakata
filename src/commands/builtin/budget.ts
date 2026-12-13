import type { LocalCommand } from "../types.ts";
import {
	getMemoryFiles,
	resolveInstructionBudgetChars,
	filterInjectedMemoryFiles,
	analyzeInstructionFiles,
} from "../../utils/instruction-files.ts";
import { peekSystemPromptSection } from "../../constants/systemPromptSections.ts";

/**
 * /budget — Analyze instruction file context budget usage.
 * Shows which files are loaded, their sizes, what gets truncated,
 * and per-section breakdown of the largest file.
 */
export const budgetCommand: LocalCommand = {
	type: "local",
	name: "budget",
	description:
		"Analyze instruction file context budget: sizes, truncation, and per-section breakdown.",
	async execute(_input, ctx) {
		if (process.env.NAKATA_SIMPLE === "1" || process.env.NAKATA_SIMPLE === "true") {
			return { content: "Instruction file budget: disabled in NAKATA_SIMPLE mode.\nThis mode does not load AGENTS.md/CLAUDE.md into the system prompt.\nBuilt-in system rules still apply; /budget does not measure the full model context." };
		}
		const budgetChars = resolveInstructionBudgetChars();
		const files = filterInjectedMemoryFiles(await getMemoryFiles(ctx.cwd));
		const { prepared, kept, truncated, rawChars, keptChars, section } = analyzeInstructionFiles(
			files,
			budgetChars,
		);
		const retainedChars = kept.reduce((n, b) => n + b.retainedChars, 0);
		const cached = peekSystemPromptSection("instruction-files");

		const lines: string[] = [
			`Instruction file budget: ${budgetChars === 0 ? "unlimited (0)" : `${budgetChars.toLocaleString()} chars`} (NAKATA_INSTRUCTION_BUDGET)`,
			"Scope: AGENTS.md/CLAUDE.md in the working-directory ancestor chain. the separate ~/.nakata user-memory scope are not loaded.",
			"Below is the current disk projection, not a snapshot of the complete live model prompt.",
			"Built-in system rules, skills, memory, tool schemas, and conversation are outside this file budget.",
			`Total raw: ${rawChars.toLocaleString()} chars → retained source: ${retainedChars.toLocaleString()} chars`,
			`Budget usage including truncation markers: ${keptChars.toLocaleString()} chars; rendered instruction section: ${section.length.toLocaleString()} chars`,
			truncated
				? `Status: TRUNCATED (${rawChars > 0 ? ((1 - retainedChars / rawChars) * 100).toFixed(0) : 0}% dropped)`
				: "Status: all files fit within budget",
			cached === undefined
				? "Process instruction cache: not resolved; this report did not populate it."
				: `Process instruction cache: ${(cached ?? "").length.toLocaleString()} chars; ${(cached ?? "") === section ? "matches disk projection" : "DIFFERS from disk projection; current files/settings are not the cached instructions"}.`,
			"The process cache is shared, so it does not prove which prompt a particular live session sent.",
			"",
		];

		// Per-file breakdown
		lines.push("Files on disk (projected injection order):");
		for (const b of prepared) {
			const keptBlock = kept.find((k) => k.path === b.path);
			const size = b.content.length;
			const keptSize = keptBlock?.retainedChars ?? 0;
			const marker = keptBlock
				? keptSize < size
					? " ✂ TRUNCATED"
					: " ✓"
				: " ✗ DROPPED";
			const pct = String(
				rawChars > 0 ? ((size / rawChars) * 100).toFixed(0) : "0",
			);
			lines.push(
				`  ${b.type.padEnd(8)} ${size.toLocaleString().padStart(7)} chars (${pct}%)${marker}  ${b.path}`,
			);
		}

		// Per-section breakdown of the largest file with KEPT/DROPPED status
		const largest = prepared[0]
			? prepared.reduce((max, b) =>
					b.content.length > max.content.length ? b : max,
				)
			: null;
		if (largest) {
			const largestKept = kept.find((k) => k.path === largest.path);
			const keptLen = largestKept?.retainedChars ?? 0;
			lines.push("");
			lines.push(
				`Largest file: ${largest.path} (${largest.content.length.toLocaleString()} chars)`,
			);

			// Match offsets in the original text, preserving every separating newline.
			const sections = largest.content.split(/\n(?=#{1,3}\s)/);
			let offset = 0;
			const droppedSections: string[] = [];
			for (const sec of sections) {
				const headingMatch = sec.match(/^(#{1,3}\s+.+)/m);
				const heading = headingMatch ? headingMatch[1]!.trim() : "(no heading)";
				const size = sec.length;
				const pct = String(
					largest.content.length > 0
						? ((size / largest.content.length) * 100).toFixed(0)
						: "0",
				);
				const secStart = offset;
				const secEnd = offset + size;
				let status: string;
				if (largestKept && secEnd <= keptLen) {
					status = "✓ KEPT";
				} else if (largestKept && secStart >= keptLen) {
					status = "✗ DROPPED";
					droppedSections.push(heading);
				} else if (largestKept) {
					status = "✂ TRUNCATED";
				} else {
					status = "✗ DROPPED";
					droppedSections.push(heading);
				}
				lines.push(
					`  ${size.toLocaleString().padStart(7)} chars (${pct.padStart(2)}%) ${status.padEnd(12)} ${heading}`,
				);
				offset = secEnd + 1;
			}

			// Dropped sections summary, ranked by criticality
			if (droppedSections.length > 0) {
				// Criticality heuristics: sections with these keywords are
				// behavioral rules the model needs every turn. Rank by score.
				const CRITICAL = [
					"strict rules",
					"godmode",
					"hates lies",
					"ihlal edilemez",
					"em-dash yasak",
					"evidence required",
					"durma yok",
					"tembellik yok",
					"otonom",
					"gece modu",
				];
				const HIGH = [
					"anti-sycophancy",
					"sycophancy",
					"zeus usage",
					"token disiplini",
					"edge-case",
					"adversarial",
					"ontology",
					"unintended behavior",
					"hook",
					"rtk",
				];
				const scoreHeading = (h: string): number => {
					const lc = h.toLowerCase();
					if (CRITICAL.some((k) => lc.includes(k))) return 3;
					if (HIGH.some((k) => lc.includes(k))) return 2;
					return 1;
				};
				const ranked = droppedSections
					.map((h) => ({ h, s: scoreHeading(h) }))
					.sort((a, b) => b.s - a.s);
				const labels: Record<number, string> = {
					3: "CRITICAL",
					2: "HIGH",
					1: "MEDIUM",
				};
				lines.push("");
				lines.push(
					`Dropped sections (${droppedSections.length}), ranked by criticality:`,
				);
				for (const { h, s } of ranked) {
					lines.push(`  ✗ [${labels[s] ?? "MEDIUM"}] ${h}`);
				}
				lines.push("");
				lines.push(
					"CRITICAL = behavioral rules the model needs every turn (GODMODE, strict rules, no stopping).",
				);
				lines.push(
					"HIGH = methodology/discipline rules (anti-sycophancy, zeus, edge-case).",
				);
				lines.push(
					"MEDIUM = persona/style/context (Atatürk, Einstein, Satoshi, automation).",
				);
			}
		}

		// Recommendations
		lines.push("");
		lines.push("Recommendations:");
		if (truncated) {
			lines.push(
				`  - Raise budget for a new process: export NAKATA_INSTRUCTION_BUDGET=${Math.ceil(rawChars * 1.1)}`,
			);
			lines.push("  - Or slim the largest file (see breakdown above)");
		}
		if (budgetChars === 12_000) {
			lines.push("  - Current budget is the default (12,000 chars)");
		}
		lines.push("  - NAKATA_LEAN=1 defaults to 4,000 chars only when NAKATA_INSTRUCTION_BUDGET is unset; 0 stays unlimited.");

		return { content: lines.join("\n") };
	},
};
