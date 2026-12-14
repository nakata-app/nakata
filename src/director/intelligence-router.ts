import type { ZeusProfileName } from "./profiles.ts";

export interface SpecialistRoute {
	profiles: ZeusProfileName[];
	requiresVerification: boolean;
	reason: string;
}

/** Pure deterministic routing layer used before model decomposition. */
export function routeSpecialists(goal: string): SpecialistRoute {
	const text = goal.toLowerCase();
	const profiles: ZeusProfileName[] = [];
	const add = (p: ZeusProfileName) => {
		if (!profiles.includes(p)) profiles.push(p);
	};

	if (/test|regression|verify|doğrula|build|typecheck|lint/.test(text)) add("tester");
	if (/security|auth|permission|secret|ssrf|injection|güvenlik/.test(text)) {
		add("reviewer");
		add("verifier");
	}
	if (/performance|latency|slow|memory|cpu|perf|yavaş/.test(text)) {
		add("scout");
		add("tester");
	}
	if (/audit|review|repo|codebase|araştır|incele|search/.test(text)) {
		add("scout");
		add("reviewer");
	}
	if (/docs?|readme|explain|anlat|document/.test(text)) add("reader");
	if (/web|latest|internet|documentation online/.test(text)) add("webscout");
	if (/edit|implement|fix|patch|refactor|modify|change|upgrade|improve|migrat(?:e|ion)|değiştir|uygula|geliştir|düzelt|yenile/.test(text)) add("editor");
	if (profiles.length === 0) add("scout");

	const mutating = profiles.includes("editor");
	const requiresVerification = mutating || profiles.includes("tester") || profiles.includes("verifier");
	if (mutating && !profiles.includes("verifier")) add("verifier");

	return {
		profiles,
		requiresVerification,
		reason: `routed ${profiles.join(", ")} from explicit task signals`,
	};
}
