import type { LocalCommand } from "../types.ts";
import {
	lessonRollingRatio,
	listAgentLessons,
	lessonLearningPaths,
	ROLLING_HARMFUL_RATIO,
	ROLLING_MIN_USES,
} from "../../harness/auto-lesson.ts";
import { listAgentSkills } from "../../skills/store.ts";
import { listMemory } from "../../memdir/memdir.ts";
import { runtimeHome } from "../../profile/runtime.ts";
import { existsSync, readdirSync } from "node:fs";

/** Count archived lessons by counting archive/ files (records are active-only). */
function countArchivedLessons(home: string): number {
	const paths = lessonLearningPaths(home);
	try {
		if (!existsSync(paths.archive)) return 0;
		return readdirSync(paths.archive).filter((f) =>
			f.toLowerCase().endsWith(".json"),
		).length;
	} catch {
		return 0;
	}
}

/** Render observed learning evidence without treating a prompt exposure as a
 * successful use. Kept separate from the command so temp-home tests never read
 * or write the live learning store. */
export function renderLearnStatus(home: string): string {
	const lessons = listAgentLessons(home);
	const skills = listAgentSkills(home);
	const memory = listMemory(home);
	const lines: string[] = ["=== Learning evidence ==="];
	const archivedLessons = countArchivedLessons(home);
	lines.push("", `Lessons: ${lessons.length} active / ${archivedLessons} archived`);
	if (lessons.length > 0) {
		const sorted = [...lessons].sort(
			(a, b) =>
				b.successCount + b.failureCount - (a.successCount + a.failureCount) ||
				b.injectionCount - a.injectionCount,
		);
		for (const lesson of sorted.slice(0, 10)) {
			const assessed = lesson.successCount + lesson.failureCount;
			const ratio = assessed > 0 ? Math.round((lesson.successCount / assessed) * 100) : null;
			const rolling = lessonRollingRatio(lesson);
			const rollingMark =
				rolling === null
					? ""
					: rolling <= ROLLING_HARMFUL_RATIO
						? ` · rolling ${Math.round(rolling * 100)}% ⚠`
						: ` · rolling ${Math.round(rolling * 100)}%`;
			lines.push(
				`  [${lesson.kind === "avoid" ? "AVOID" : "DO"}] ${lesson.name} — ${lesson.injectionCount} exposed · ${assessed} assessed: ${lesson.successCount} ok, ${lesson.failureCount} fail${ratio === null ? "" : ` (${ratio}%)`}${rollingMark}`,
			);
		}
		if (sorted.length > 10) lines.push(`  … and ${sorted.length - 10} more`);
		const meaningful = lessons.filter(
			(lesson) => lesson.successCount + lesson.failureCount >= ROLLING_MIN_USES,
		);
		if (meaningful.length > 0) {
			const best = [...meaningful].sort((a, b) => {
				const aAssessed = a.successCount + a.failureCount;
				const bAssessed = b.successCount + b.failureCount;
				return b.successCount / bAssessed - a.successCount / aAssessed;
			})[0]!;
			const assessed = best.successCount + best.failureCount;
			lines.push(
				`  Best correlated outcome: ${best.name} — ${Math.round((best.successCount / assessed) * 100)}% over ${assessed} assessed execution(s)`,
			);
		}
	} else {
		lines.push("  (none)");
	}

	lines.push("", `Skills: ${skills.length}`);
	for (const skill of [...skills]
		.sort((a, b) => b.successCount + b.failureCount - (a.successCount + a.failureCount))
		.slice(0, 5)) {
		const assessed = skill.successCount + skill.failureCount;
		const ratio = assessed > 0 ? Math.round((skill.successCount / assessed) * 100) : null;
		lines.push(
			`  ${skill.name} — ${skill.injectionCount} exposed · ${assessed} assessed: ${skill.successCount} ok, ${skill.failureCount} fail${ratio === null ? "" : ` (${ratio}%)`}`,
		);
	}

	lines.push("", `Memory facts: ${memory.length} file(s)`);
	for (const item of memory.slice(0, 8)) {
		const preview = item.preview.length > 60 ? `${item.preview.slice(0, 60)}…` : item.preview;
		lines.push(`  ${item.name} — ${preview}`);
	}
	lines.push("", `Lesson telemetry: ${lessonLearningPaths(home).telemetry}`);
	lines.push("Exposure means the evidence reached a model request; assessed outcome is correlation, not proof of causation.");
	lines.push("Historical counters may predate execution-scoped tracking and are not retroactively verified.");
	return lines.join("\n");
}

export const learnStatusCommand: LocalCommand = {
	type: "local",
	name: "learn-status",
	description:
		"Show learned evidence exposures and assessed outcomes without claiming causation.",
	async execute() {
		return { content: renderLearnStatus(runtimeHome()) };
	},
};
