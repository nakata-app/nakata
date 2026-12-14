export interface SwarmTaskLike {
	title: string;
	prompt: string;
	success: string;
	readOnly: boolean;
	dependsOn?: number[];
	role?: "worker" | "verifier";
}
type SwarmTask = SwarmTaskLike;

import { createHash } from "node:crypto";

export function normalizeSwarmTaskKey(task: SwarmTask): string {
	return createHash("sha256").update(JSON.stringify({
		title: task.title.trim(),
		prompt: task.prompt.trim(),
		success: task.success.trim(),
		readOnly: task.readOnly,
	})).digest("hex");
}

/**
 * Expand caller tasks into the durable execution DAG.
 * Mutation nodes receive verifier barriers; dependency indexes are remapped to
 * the strongest completion barrier for each original node.
 */
export function prepareSwarmTaskDag(
	tasks: SwarmTask[],
	isHighRiskWrite: (title: string, prompt: string, success: string) => boolean,
): SwarmTask[] {
	for (let index = 0; index < tasks.length; index++) {
		for (const dep of tasks[index]?.dependsOn ?? []) {
			if (!Number.isInteger(dep) || dep < 0 || dep >= index) throw new Error("Swarm dependencies must reference earlier task indexes");
		}
	}
	const hasDependencies = tasks.some(task => (task.dependsOn?.length ?? 0) > 0);
	const source: Array<{ task: SwarmTask; originalIndex: number }> = [];
	if (hasDependencies) tasks.forEach((task, originalIndex) => source.push({ task, originalIndex }));
	else {
		const seen = new Set<string>();
		tasks.forEach((task, originalIndex) => {
			const key = normalizeSwarmTaskKey(task);
			if (seen.has(key)) return;
			seen.add(key);
			source.push({ task, originalIndex });
		});
	}
	const prepared: SwarmTask[] = [];
	const completionIndexByOriginal = new Map<number, number>();
	for (const { task, originalIndex } of source) {
		const mappedDeps = (task.dependsOn ?? []).map(dep => {
			const completion = completionIndexByOriginal.get(dep);
			if (completion === undefined) throw new Error("Swarm dependency could not be resolved");
			return completion;
		});
		const writerIndex = prepared.length;
		prepared.push({ ...task, ...(mappedDeps.length ? { dependsOn: [...new Set(mappedDeps)] } : { dependsOn: undefined }), role: task.role ?? "worker" });
		if (task.readOnly || task.role === "verifier") {
			completionIndexByOriginal.set(originalIndex, writerIndex);
			continue;
		}
		const verifierIndex = prepared.length;
		prepared.push({
			title: `Verify: ${task.title}`,
			prompt: [
				"Independently verify the completed write task against the current working tree.",
				"Do not trust the writer summary. Inspect the resulting files and relevant regressions directly.",
				`Original task: ${task.prompt}`,
				`Required success: ${task.success}`,
				'Your SVELKA_EVIDENCE object MUST include "verdict":"pass" only if the success condition is actually supported; otherwise use "verdict":"fail".',
			].join("\n"),
			success: `Independent verification of: ${task.success}`,
			readOnly: false,
			dependsOn: [writerIndex],
			role: "verifier",
		});
		if (isHighRiskWrite(task.title, task.prompt, task.success)) {
			const adversarialIndex = prepared.length;
			prepared.push({
				title: `Adversarial verify: ${task.title}`,
				prompt: [
					"Adversarially verify the completed high-risk write task against the current working tree.",
					"Act as a counterexample hunter: try to break the change. Attempt the bypass, replay the failure, re-run the exploit steps, or construct the racing interleaving.",
					"A claim survives only if no counterexample is found. Do not trust the writer summary or the first verifier. Inspect the resulting files and relevant regressions directly.",
					`Original task: ${task.prompt}`,
					`Required success: ${task.success}`,
					'Your SVELKA_EVIDENCE object MUST include "verdict":"pass" only if no counterexample was found and the success condition is actually supported; otherwise use "verdict":"fail".',
				].join("\n"),
				success: `Adversarial verification of: ${task.success}`,
				readOnly: false,
				dependsOn: [verifierIndex],
				role: "verifier",
			});
			completionIndexByOriginal.set(originalIndex, adversarialIndex);
		} else completionIndexByOriginal.set(originalIndex, verifierIndex);
	}
	return prepared;
}
