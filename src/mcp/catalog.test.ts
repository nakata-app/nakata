import { describe, expect, test } from "bun:test";
import { authoritativeDomainFor, findCatalogEntry, searchCatalog } from "./catalog.ts";

describe("REA MCP catalog integration", () => {
	test("pins the persistent REA MCP registration to the reviewed release", () => {
		const rea = findCatalogEntry("rea");
		expect(rea).toBeDefined();
		expect(rea?.command).toBe("npx");
		expect(rea?.args).toEqual(["-y", "rea-agents@3.2.1", "mcp"]);
		expect(rea?.source).toBe("https://github.com/morluto/rea");
		expect(rea?.license).toBe("MIT");
		expect(rea?.readOnlyServer).not.toBe(true);
		expect(rea?.tools?.length).toBe(19);
		expect(rea?.tools).toEqual(expect.arrayContaining([
			"inspect_artifact",
			"binary_overview",
			"trace_feature",
			"compare_application_versions",
			"verify_reconstruction",
			"list_unknowns",
		]));
		expect(rea?.tools).not.toContain("capture_process_scenario");
		expect(rea?.tools).not.toContain("set_comment");
	});

	test("is discoverable from reverse-engineering and binary intent", () => {
		expect(searchCatalog("reverse engineering").map((entry) => entry.name)).toContain("rea");
		expect(searchCatalog("binary").map((entry) => entry.name)).toContain("rea");
		expect(searchCatalog("tersine mühendislik").map((entry) => entry.name)).toContain("rea");
	});

	test("declares REA as the evidence source for implementation archaeology", () => {
		const domain = authoritativeDomainFor("rea");
		expect(domain).toContain("source inspection is insufficient");
		expect(domain).toContain("decompiled functions");
		expect(domain).toContain("comparisons between builds");
	});
});
