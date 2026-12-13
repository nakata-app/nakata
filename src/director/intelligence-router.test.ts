import { expect, test } from "bun:test";
import { routeSpecialists } from "./intelligence-router.ts";

test("implementation routes an editor plus independent verifier", () => {
	const route = routeSpecialists("Implement the patch and verify regression tests");
	expect(route.profiles).toContain("editor");
	expect(route.profiles).toContain("verifier");
	expect(route.requiresVerification).toBe(true);
});

test("security work receives review and verification specialists", () => {
	const route = routeSpecialists("Audit auth permission and SSRF security");
	expect(route.profiles).toContain("reviewer");
	expect(route.profiles).toContain("verifier");
});

test("unknown work stays cheap", () => {
	expect(routeSpecialists("understand this").profiles).toEqual(["scout"]);
});


test("upgrade and Turkish development requests route as mutations", () => {
	for (const goal of [
		"upgrade the CLI architecture",
		"refactor and improve the provider runtime",
		"Svelka intelligence sistemini geliştir ve düzelt",
	]) {
		const route = routeSpecialists(goal);
		expect(route.profiles).toContain("editor");
		expect(route.profiles).toContain("verifier");
	}
});
