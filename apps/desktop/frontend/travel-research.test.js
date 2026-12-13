import { describe, expect, test } from "bun:test";
import {
	TRAVEL_RESEARCH_ENDPOINT,
	fetchTravelResearch,
	travelResearchAppendix,
	travelResearchContext,
} from "./travel-research.js";

describe("travel-research", () => {
	test("travelResearchContext handles empty or missing sources", () => {
		const out = travelResearchContext({ sources: [] });
		expect(out).toContain("No external source extracts were available");
	});

	test("travelResearchContext distinguishes live vs background sources and image intent", () => {
		const live = travelResearchContext({
			searchAvailable: true,
			searchedAt: "2026-11-01",
			imageIntentRequested: false,
			sources: [{ title: "Kyoto Guide", url: "https://example.com/kyoto", content: "Temples and shrines" }],
		});
		expect(live).toContain("live web search results");
		expect(live).toContain("No image request was made");
		expect(live).toContain("[S1] Kyoto Guide");

		const bg = travelResearchContext({
			searchAvailable: false,
			imageIntentRequested: true,
			images: [{ url: "https://upload.wikimedia.org/a.jpg" }],
			sources: [{ title: "Kyoto", url: "https://example.com/bg", content: "History" }],
		});
		expect(bg).toContain("encyclopedic background results only");
		expect(bg).toContain("verified images may be included");
	});

	test("travelResearchAppendix filters non-https sources and non-Wikimedia images", () => {
		const appendix = travelResearchAppendix({
			searchAvailable: true,
			imageIntentRequested: true,
			sources: [
				{ title: "Valid [Site]", url: "https://example.com/a" },
				{ title: "Insecure", url: "http://example.com/b" },
			],
			images: [
				{
					url: "https://upload.wikimedia.org/wikipedia/commons/a/a.jpg",
					pageUrl: "https://commons.wikimedia.org/wiki/File:A.jpg",
					title: "Tower [View]",
					artist: "Alice *Smith*",
					license: "CC BY 4.0",
					licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
				},
				{
					url: "https://evil.example.com/x.jpg",
					pageUrl: "https://commons.wikimedia.org/wiki/File:X.jpg",
				},
			],
		});
		expect(appendix).toContain("### Araştırma kaynakları");
		expect(appendix).toContain("[Valid Site](https://example.com/a)");
		expect(appendix).not.toContain("http://example.com/b");
		expect(appendix).toContain("### Görsel referanslar");
		expect(appendix).toContain("![Tower View](https://upload.wikimedia.org/wikipedia/commons/a/a.jpg)");
		expect(appendix).not.toContain("evil.example.com");
	});

	test("fetchTravelResearch posts query and propagates imageIntentRequested", async () => {
		let captured = null;
		const res = await fetchTravelResearch(
			[{ role: "user", text: "Show me photos of Lisbon" }],
			{
				deviceId: "dev-1",
				fetchFn: async (url, init) => {
					captured = { url, init };
					return { ok: true, json: async () => ({ ok: true, searchAvailable: true, sources: [] }) };
				},
			},
		);
		expect(captured.url).toBe(TRAVEL_RESEARCH_ENDPOINT);
		expect(captured.init.headers["X-Nakata-Device"]).toBe("dev-1");
		const payload = JSON.parse(captured.init.body);
		expect(payload.includeImages).toBe(true);
		expect(res.imageIntentRequested).toBe(true);
	});

	test("fetchTravelResearch returns null on network error or non-ok response", async () => {
		expect(await fetchTravelResearch([], { fetchFn: async () => ({ ok: false }) })).toBeNull();
		expect(await fetchTravelResearch([], { fetchFn: async () => { throw new Error("offline"); } })).toBeNull();
	});
});
